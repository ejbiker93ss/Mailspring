import { ipcRenderer } from 'electron';
import SummerMailStore from 'summermail-store';
import { DraftEditingSession } from './draft-editing-session';
import {
  buildSelectionQuoteHTML,
  buildSelectionQuotePlainText,
  insertSelectionQuote,
} from '../../services/selection-quote';
import DraftFactory, { ReplyType, ReplyBehavior } from './draft-factory';
import { AccountStore } from './account-store';
import DatabaseStore from './database-store';
import { SendActionsStore } from './send-actions-store';
import FocusedContentStore from './focused-content-store';
import { SyncbackDraftTask } from '../tasks/syncback-draft-task';
import { SyncbackMetadataTask } from '../tasks/syncback-metadata-task';
import { SendDraftTask } from '../tasks/send-draft-task';
import { DestroyDraftTask } from '../tasks/destroy-draft-task';
import { Thread } from '../models/thread';
import { Contact } from '../models/contact';
import { Message } from '../models/message';
import * as Actions from '../actions';
import TaskQueue from './task-queue';
import MessageBodyProcessor from './message-body-processor';
import { MessageStore } from './message-store';
import SoundRegistry from '../../registries/sound-registry';
import * as ExtensionRegistry from '../../registries/extension-registry';
import { localized } from '../../intl';
import { DatabaseChangeRecord } from './database-change-record';
import UnthreadedState from './unthreaded-state';
import { DraftSendState, draftSendStateForDelay } from './draft-send-state';

interface IThreadMessageModelOrId {
  thread?: Thread;
  threadId?: string;
  message?: Message;
  messageId?: string;
}

const { DefaultSendActionKey } = SendActionsStore;
const SendAgainSourceTimeoutMs = 10_000;

function canDuplicateMessage(message: Message) {
  if (message.body == null || (message.smHasAttachments && !message.smAttachmentHydratedV1)) {
    return false;
  }
  if (
    message.folder?.role !== 'sent' ||
    message.to.length ||
    message.cc.length ||
    message.bcc.length
  ) {
    return true;
  }
  const account = AccountStore.accountForId(message.accountId);
  return account?.provider !== 'smartermail' || !account.settings?.smartermail_server;
}

/*
Public: DraftStore responds to Actions that interact with Drafts and exposes
public getter methods to return Draft objects and sessions.

It also creates and queues {Task} objects to persist changes to the SummerMail
API.

Remember that a "Draft" is actually just a "Message" with `draft: true`.

Section: Drafts
*/
class DraftStore extends SummerMailStore {
  _draftSessions: { [headerMessageId: string]: DraftEditingSession } = {};
  _draftsSending: { [headerMessageId: string]: DraftSendState | boolean } = {};
  _pendingReplies = new Map<string, Promise<{ headerMessageId: string; draft: Message }>>();

  constructor() {
    super();
    this.listenTo(DatabaseStore, this._onDataChanged);
    this.listenTo(Actions.composeReply, this._onComposeReply);
    this.listenTo(Actions.quoteSelection, this._onQuoteSelection);
    this.listenTo(Actions.composeForward, this._onComposeForward);
    this.listenTo(Actions.composeSendAgain, this._onComposeSendAgain);
    this.listenTo(Actions.composeAndSendForward, this._onComposeAndSendForward);
    this.listenTo(Actions.composePopoutDraft, this._onPopoutDraft);
    this.listenTo(Actions.composeNewBlankDraft, this._onPopoutBlankDraft);
    this.listenTo(Actions.composeNewDraftToRecipient, this._onPopoutNewDraftToRecipient);
    this.listenTo(Actions.draftDeliveryFailed, this._onSendDraftFailed);
    this.listenTo(Actions.draftDeliverySucceeded, this._onSendDraftSuccess);
    this.listenTo(Actions.sendQuickReply, this._onSendQuickReply);

    if (AppEnv.isMainWindow()) {
      ipcRenderer.on('new-message', () => {
        Actions.composeNewBlankDraft();
      });
    }

    // Remember that these two actions only fire in the current window and
    // are picked up by the instance of the DraftStore in the current
    // window.
    this.listenTo(Actions.sendDraft, this._onSendDraft);
    this.listenTo(Actions.destroyDraft, this._onDestroyDraft);

    AppEnv.onBeforeUnload(this._onBeforeUnload);

    ipcRenderer.on('mailto', this._onHandleMailtoLink);
    ipcRenderer.on('mailfiles', this._onHandleMailFiles);

    setInterval(
      () => {
        // Slate is unable to properly clear it's caches, so we help it out
        // by flushing them periodically. We care about this a lot because
        // the app is on the same "web page" forever.
        require('slate').resetMemoization();
      },
      5 * 60 * 1000
    ); // 5 min
  }

  /**
  Fetch a {DraftEditingSession} for displaying and/or editing the
  draft with `headerMessageId`.

  @param {String} headerMessageId - The headerMessageId of the draft.
  @returns {Promise} - Resolves to an {DraftEditingSession} for the draft once it has been prepared
  */
  async sessionForClientId(headerMessageId: string) {
    if (!headerMessageId) {
      throw new Error('DraftStore::sessionForClientId requires a headerMessageId');
    }
    if (!this._draftSessions[headerMessageId]) {
      this._draftSessions[headerMessageId] = this._createSession(headerMessageId);
    }
    await this._draftSessions[headerMessageId].prepare();
    return this._draftSessions[headerMessageId];
  }

  // Public: Look up the sending state of the given draft headerMessageId.
  // In popout windows the existance of the window is the sending state.
  isSendingDraft(headerMessageId: string) {
    return !!this._draftsSending[headerMessageId];
  }

  sendStateForDraft(headerMessageId: string): DraftSendState | null {
    const state = this._draftsSending[headerMessageId];
    // Keep boolean compatibility for plugins and older tests that set this map directly.
    if (state === true) return { phase: 'sending' };
    return state || null;
  }

  _doneWithSession(session: DraftEditingSession) {
    session.teardown();
    delete this._draftSessions[session.headerMessageId];
  }

  _cleanupAllSessions() {
    Object.values(this._draftSessions).forEach((session) => {
      this._doneWithSession(session);
    });
  }

  _onBeforeUnload = (readyToUnload: () => void) => {
    const promises = [];
    let waitingForDraftWork = false;

    // Normally we'd just append all promises, even the ones already
    // fulfilled (nothing to save), but in this case we only want to
    // block window closing if we have to do real work. Calling
    // window.close() within on onbeforeunload could do weird things.
    Object.values(this._draftSessions).forEach((session) => {
      if (session.hasPendingAttachmentWork() || session.hasPendingAccountChange()) {
        waitingForDraftWork = true;
        promises.push(
          session.waitForPendingAttachmentWork().then(async () => {
            const completedDraft = session.draft();
            if (!completedDraft) return;
            if (completedDraft.id && completedDraft.pristine && !AppEnv.isMainWindow()) {
              Actions.queueTask(
                new DestroyDraftTask({
                  messageIds: [completedDraft.id],
                  accountId: completedDraft.accountId,
                })
              );
            } else {
              await session.changes.commit();
            }
          })
        );
        return;
      }

      const draft = session.draft();
      if (!draft || !draft.id) {
        return;
      }

      // Only delete pristine drafts if we're in popout composers. From the
      // main window we can't know if the draft session may also be open in
      // a popout and have content there.
      if (draft.pristine && !AppEnv.isMainWindow()) {
        Actions.queueTask(
          new DestroyDraftTask({
            messageIds: [draft.id],
            accountId: draft.accountId,
          })
        );
      } else if (session.changes.isDirty()) {
        promises.push(session.changes.commit());
      }
    });

    if (promises.length > 0) {
      let done = () => {
        done = null;
        this._draftSessions = {};
        // We have to wait for accumulateAndTrigger() in the DatabaseStore to
        // send events to ActionBridge before closing the window.
        setTimeout(readyToUnload, 15);
      };

      // Ordinary draft writes should not hold window closing for more than 700ms.
      // We may not be able to save the draft once the main window has closed
      // and the mailsync bridge is unavailable, don't want to hang forever.
      // Keep the renderer alive while pasted files are copied or the draft is
      // moving between accounts so that it can finish saving those edits.
      if (!waitingForDraftWork) {
        setTimeout(() => {
          if (done) done();
        }, 700);
      }
      Promise.all(promises).then(
        () => {
          if (done) done();
        },
        (error) => {
          AppEnv.reportError(error);
        }
      );
      return false;
    }

    // Continue closing
    return true;
  };

  _onDataChanged = (change: DatabaseChangeRecord<Message>) => {
    if (change.objectClass !== Message.name) {
      return;
    }
    const drafts = change.objects.filter((msg) => msg.draft);
    if (drafts.length === 0) {
      return;
    }

    // if the user has canceled an undo send, ensure we no longer show "sending..."
    // this is a fake status!
    for (const draft of drafts) {
      if (this.sendStateForDraft(draft.headerMessageId)?.phase === 'countdown') {
        const m = draft.metadataForPluginId('send-later') as any;
        if (m && m.isUndoSend && !m.expiration) {
          delete this._draftsSending[draft.headerMessageId];
        }
      }
    }

    // allow draft editing sessions to update
    this.trigger(change);
  };

  _onSendQuickReply = async (context: IThreadMessageModelOrId, body: string) => {
    if (AppEnv.config.get('core.sending.sounds')) {
      SoundRegistry.playSound('hit-send');
    }

    const resolved = await this._modelifyContext(context);
    if (!resolved.message || !resolved.thread) return;

    const draft = await DraftFactory.createDraftForReply({ ...resolved, type: 'reply' });
    draft.body = `${body}\n\n${draft.body}`;
    draft.pristine = false;

    const t = new SyncbackDraftTask({ draft });
    Actions.queueTask(t);
    await TaskQueue.waitForPerformLocal(t);
    Actions.sendDraft(draft.headerMessageId);
  };

  _onComposeReply = async ({
    thread,
    threadId,
    message,
    messageId,
    popout,
    type,
    behavior,
  }: IThreadMessageModelOrId & {
    popout?: boolean;
    type: ReplyType;
    behavior: ReplyBehavior;
  }) => {
    const key = JSON.stringify([
      thread?.accountId || message?.accountId,
      thread?.id || threadId,
      message?.id || messageId,
      type,
      behavior,
      !!popout,
    ]);
    const pending = this._pendingReplies.get(key);
    if (pending) return pending;

    // Keep the operation shared until the local save finishes, when the new
    // draft can finally be discovered by the conversation's message list.
    const operation = (async () => {
      const resolved = await this._modelifyContext({ thread, threadId, message, messageId });
      if (!resolved.message || !resolved.thread) return;
      const draft = await DraftFactory.createOrUpdateDraftForReply({ ...resolved, type, behavior });
      return this._finalizeAndPersistNewMessage(draft, {
        popout,
        prepareNewDraft: !this._draftSessions[draft.headerMessageId],
      });
    })();
    this._pendingReplies.set(key, operation);
    try {
      return await operation;
    } finally {
      this._pendingReplies.delete(key);
    }
  };

  _onQuoteSelection = async ({
    thread,
    threadId,
    message,
    messageId,
    text,
  }: IThreadMessageModelOrId & { text: string }) => {
    const selectedText = (text || '').trim();
    if (!selectedText) return;

    const resolved = await this._modelifyContext({ thread, threadId, message, messageId });
    if (!resolved.message || !resolved.thread) return;

    // In a conversation, a quote acts as a reply to the newest real message even
    // when the selected words came from an older message. In unthreaded mode the
    // selected message is the reply target. Attribution below deliberately stays
    // tied to resolved.message because that is who wrote the selected text.
    let replyMessage = resolved.message;
    if (!UnthreadedState.enabled()) {
      const messages = await DatabaseStore.findAll<Message>(Message, {
        threadId: resolved.thread.id,
        draft: false,
      })
        .order(Message.attributes.date.descending())
        .include(Message.attributes.body)
        .limit(10);
      replyMessage = messages.find((item) => !item.isHidden()) || replyMessage;
    }

    // Prefer a mounted / preparing composer session. The draft can have a live
    // editor before MessageStore receives its database change, particularly when
    // the reply placeholder was just activated. Looking only in MessageStore in
    // that window creates a second draft and leaves two composers in the thread.
    const activeDraft = Object.values(this._draftSessions)
      .map((session) => session.draft())
      .filter((item) => item && item.draft && item.threadId === resolved.thread.id)
      .pop();
    const existingDraft =
      activeDraft ||
      MessageStore.items()
        .filter((item) => item.draft && item.threadId === resolved.thread.id)
        .pop();

    let draft = existingDraft;
    if (!draft) {
      const type =
        AppEnv.config.get('core.sending.defaultReplyType') === 'reply-all' ? 'reply-all' : 'reply';
      draft = await DraftFactory.createDraftForReply({
        thread: resolved.thread,
        message: replyMessage,
        type,
      });
      await this._finalizeAndPersistNewMessage(draft);
    }

    const session = await this.sessionForClientId(draft.headerMessageId);
    const editableDraft = session.draft();
    if (!editableDraft) return;

    const author =
      resolved.message.from && resolved.message.from[0]
        ? resolved.message.from[0].displayName({ compact: true })
        : undefined;
    const quote = editableDraft.plaintext
      ? `\n\n${buildSelectionQuotePlainText(selectedText, author)}\n\n`
      : buildSelectionQuoteHTML(selectedText, author);
    const body = editableDraft.plaintext
      ? `${editableDraft.body || ''}${quote}`
      : insertSelectionQuote(editableDraft.body, quote);

    session.changes.add({ body, pristine: false });
  };

  _onComposeForward = async ({
    thread,
    threadId,
    message,
    messageId,
    popout,
  }: IThreadMessageModelOrId & { popout?: boolean }) => {
    return await this._composeForward({
      thread: thread,
      threadId: threadId,
      message: message,
      messageId: messageId,
      popout: popout,
    });
  };

  _onComposeSendAgain = async ({
    thread,
    threadId,
    message,
    messageId,
  }: IThreadMessageModelOrId) => {
    const resolved = await this._modelifyContext({ thread, threadId, message, messageId });
    if (!resolved.message) return;

    // A message selected from the list may never have been opened. Load the
    // original before duplicating it so a cache miss cannot produce an empty draft.
    const source = await this._loadSendAgainSource(resolved.message);
    if (!source) {
      AppEnv.showErrorDialog(
        localized('Could not retrieve the original message. Please try again.')
      );
      return;
    }

    const draft = await DraftFactory.createDraftForSendAgain(source);
    return this._finalizeAndPersistNewMessage(draft, {
      popout: true,
      prepareNewDraft: false,
    });
  };

  private _loadSendAgainSource(message: Message): Promise<Message | null> {
    if (canDuplicateMessage(message)) return Promise.resolve(message);

    return new Promise((resolve) => {
      const finish = (source: Message | null) => {
        clearTimeout(timeout);
        unlisten();
        resolve(source);
      };
      const timeout = setTimeout(() => finish(null), SendAgainSourceTimeoutMs);
      const unlisten = DatabaseStore.listen(async (change) => {
        if (
          change.objectClass !== Message.name ||
          !change.objects.some((obj) => obj.id === message.id)
        ) {
          return;
        }
        try {
          const source = await DatabaseStore.find<Message>(Message, message.id).include(
            Message.attributes.body
          );
          if (source && canDuplicateMessage(source)) finish(source);
        } catch (error) {
          console.error('Could not load message for Send Again', error);
          finish(null);
        }
      });
      Actions.fetchBodies([message]);
    });
  }

  _onComposeAndSendForward = async ({
    thread,
    threadId,
    message,
    messageId,
    to,
  }: IThreadMessageModelOrId & { to?: Contact[] }) => {
    const { headerMessageId, draft } = await this._composeForward(
      {
        thread: thread,
        threadId: threadId,
        message: message,
        messageId: messageId,
      },
      to
    );
    Actions.sendDraft(headerMessageId);
  };

  _composeForward = async (
    {
      thread,
      threadId,
      message,
      messageId,
      popout,
    }: IThreadMessageModelOrId & { popout?: boolean },
    to?: Contact[]
  ) => {
    const resolved = await this._modelifyContext({ thread, threadId, message, messageId });
    if (!resolved.message || !resolved.thread) return;
    const draft = await DraftFactory.createDraftForForward(resolved);
    if (to) {
      draft.to = to;
    }
    return this._finalizeAndPersistNewMessage(draft, { popout });
  };

  _modelifyContext({
    thread,
    threadId,
    message,
    messageId,
  }: IThreadMessageModelOrId): Promise<{ thread: Thread; message: Message }> {
    const queries: {
      thread?: Thread | { then: (next: any) => Promise<Thread> };
      message?: Message | { then: (next: any) => Promise<Message> };
    } = {};

    if (thread) {
      if (!(thread instanceof Thread)) {
        throw new Error(
          'newMessageWithContext: `thread` present, expected a Model. Maybe you wanted to pass `threadId`?'
        );
      }
      queries.thread = thread;
    } else if (threadId && threadId.length) {
      queries.thread = DatabaseStore.find<Thread>(Thread, threadId);
    } else {
      throw new Error('newMessageWithContext: `thread` or `threadId` is required.');
    }

    if (message) {
      if (!(message instanceof Message)) {
        throw new Error(
          'newMessageWithContext: `message` present, expected a Model. Maybe you wanted to pass `messageId`?'
        );
      }
      queries.message = message;
    } else if (messageId && messageId.length) {
      queries.message = DatabaseStore.find<Message>(Message, messageId).include(
        Message.attributes.body
      );
    } else {
      queries.message = DatabaseStore.findAll<Message>(Message, { threadId: threadId || thread.id })
        .order(Message.attributes.date.descending())
        .include(Message.attributes.body)
        .limit(10)
        .then((messages) => messages.find((m) => !m.isHidden()));
    }

    return Promise.props(queries);
  }

  async _finalizeAndPersistNewMessage(
    draft: Message,
    { popout, prepareNewDraft = true }: { popout?: boolean; prepareNewDraft?: boolean } = {}
  ) {
    // Give extensions an opportunity to perform additional setup to the draft
    if (prepareNewDraft) {
      ExtensionRegistry.Composer.extensions().forEach((extension) => {
        if (!extension.prepareNewDraft) {
          return;
        }
        extension.prepareNewDraft({ draft });
      });
    }

    // Optimistically create a draft session and hand it the draft so that it
    // doesn't need to do a query for it a second from now when the composer wants it.
    if (!this._draftSessions[draft.headerMessageId]) {
      this._createSession(draft.headerMessageId, draft);
    }

    const task = new SyncbackDraftTask({ draft });
    Actions.queueTask(task);

    await TaskQueue.waitForPerformLocal(task);
    if (popout) {
      this._onPopoutDraft(draft.headerMessageId);
    }

    // In Playwright E2E tests, mailsync is not running so the draft is never
    // persisted and no database delta is emitted. Emit a synthetic change record
    // so that MessageStore picks up the draft and renders the inline composer.
    if (process.env.PLAYWRIGHT && !popout) {
      // Assign a temporary id if mailsync hasn't provided one, so that
      // Message.isHidden() and other code that reads `id` doesn't throw.
      if (!draft.id) {
        draft.id = `draft-${draft.headerMessageId}`;
      }
      DatabaseStore.trigger(
        new DatabaseChangeRecord({
          type: 'persist',
          objectClass: Message.name,
          objects: [draft],
          objectsRawJSON: [draft.toJSON()],
        })
      );
    }

    return { headerMessageId: draft.headerMessageId, draft };
  }

  _createSession(headerMessageId: string, draft?: Message) {
    this._draftSessions[headerMessageId] = new DraftEditingSession(headerMessageId, draft);
    return this._draftSessions[headerMessageId];
  }

  _onPopoutNewDraftToRecipient = async (contact: Contact) => {
    const draft = await DraftFactory.createDraft({ to: [contact] });
    await this._finalizeAndPersistNewMessage(draft, { popout: true });
  };

  _onPopoutBlankDraft = async () => {
    const draft = await DraftFactory.createDraft();
    const { headerMessageId } = await this._finalizeAndPersistNewMessage(draft);
    await this._onPopoutDraft(headerMessageId, { newDraft: true });
  };

  _onPopoutDraft = async (
    headerMessageId: string,
    {
      draftId,
      ...options
    }: {
      draftId?: string;
      newDraft?: boolean;
      errorMessage?: string;
      errorDetail?: string;
    } = {}
  ) => {
    if (headerMessageId == null) {
      throw new Error('DraftStore::onPopoutDraftId - You must provide a headerMessageId');
    }

    let draft: Message;
    try {
      const session = this._draftSessions[headerMessageId];
      if (session && (!draftId || session.draft()?.id === draftId)) {
        await session.waitForPendingAttachmentWork();
        await session.changes.commit();
      }

      if (draftId) {
        draft = await DatabaseStore.findBy<Message>(Message, {
          id: draftId,
          headerMessageId,
          draft: true,
        }).include(Message.attributes.body);
      }
      // The row may have moved to another account since the list last refreshed.
      if (!draft) {
        draft = await DatabaseStore.findBy<Message>(Message, {
          headerMessageId,
          draft: true,
        }).include(Message.attributes.body);
      }
      if (!draft && !draftId) {
        draft = (await this.sessionForClientId(headerMessageId)).draft();
      }
    } catch (error) {
      AppEnv.reportError(error);
    }
    if (!draft) {
      AppEnv.showErrorDialog(localized('Could not open the draft.'));
      return;
    }
    const draftJSON = draft.toJSON();

    // Since we pass a windowKey, if the popout composer draft already
    // exists we'll simply show that one instead of spawning a whole new
    // window.
    AppEnv.newWindow({
      hidden: true, // We manually show in ComposerWithWindowProps::onDraftReady
      windowType: 'composer',
      windowKey: `composer-${headerMessageId}`,
      windowProps: { ...options, headerMessageId, draftJSON },
      title: options.newDraft ? localized('New Message') : localized('Message'),
    });
  };

  _onHandleMailtoLink = async (event: Electron.IpcRendererEvent, urlString: string) => {
    // returned promise is just used for specs
    const draft = await DraftFactory.createDraftForMailto(urlString);
    try {
      await this._finalizeAndPersistNewMessage(draft, { popout: true });
    } catch (err) {
      AppEnv.showErrorDialog(err.toString());
    }
  };

  _onHandleMailFiles = async (event: Electron.IpcRendererEvent, paths: string[]) => {
    // returned promise is just used for specs
    const draft = await DraftFactory.createDraft();
    const { headerMessageId } = await this._finalizeAndPersistNewMessage(draft);

    let remaining = paths.length;
    const callback = () => {
      remaining -= 1;
      if (remaining === 0) {
        this._onPopoutDraft(headerMessageId);
      }
    };

    paths.forEach((path) => {
      Actions.addAttachment({
        filePath: path,
        headerMessageId: headerMessageId,
        onCreated: callback,
      });
    });
  };

  _onDestroyDraft = ({
    accountId,
    headerMessageId,
    id,
  }: {
    accountId: string;
    headerMessageId: string;
    id?: string;
  }) => {
    const session = this._draftSessions[headerMessageId];

    // Immediately reset any pending changes so no saves occur
    if (session) {
      this._doneWithSession(session);
    }
    if (id && !MessageStore.dismissDraft(id)) return;

    // Stop any pending tasks related to the draft
    TaskQueue.queue().forEach((task) => {
      if (task instanceof SyncbackDraftTask && task.headerMessageId === headerMessageId) {
        Actions.cancelTask(task);
      }
      if (task instanceof SendDraftTask && task.headerMessageId === headerMessageId) {
        Actions.cancelTask(task);
      }
    });

    // Queue the task to destroy the draft
    if (id) {
      const task = new DestroyDraftTask({ accountId, messageIds: [id] });
      Actions.queueTask(task);
      TaskQueue.waitForPerformLocal(task)
        .then(async (completed) => {
          // Local failure leaves the original row intact. Make it accessible
          // again instead of leaving the failed discard hidden.
          if (completed.error || completed.status === 'cancelled') {
            await MessageStore.restoreDraft(id);
            if (completed.error) {
              AppEnv.showErrorDialog(localized('Could not delete the draft.'));
            }
          }
        })
        .catch((error) => {
          AppEnv.reportError(error);
          AppEnv.showErrorDialog(localized('Could not delete the draft.'));
        });
    } else {
      console.warn('Tried to delete a draft that had no ID assigned yet.');
    }

    if (AppEnv.isComposerWindow()) {
      AppEnv.close();
    }
  };

  _onSendDraft = async (
    headerMessageId: string,
    options: { delay?: number; actionKey?: string } = {}
  ) => {
    const { delay = AppEnv.config.get('core.sending.undoSend'), actionKey = DefaultSendActionKey } =
      options;

    const previousSendState = this.sendStateForDraft(headerMessageId);
    const sendStartedAt = Date.now();
    this._draftsSending[headerMessageId] = draftSendStateForDelay(delay, sendStartedAt);

    // The first send waits to notify until the latest editor changes are committed below.
    // A delayed send is already visible, so notify immediately when it transitions to the
    // real delivery phase.
    if (previousSendState) {
      this.trigger({ headerMessageId });
    }

    const sendAction = SendActionsStore.sendActionForKey(actionKey);
    if (!sendAction) {
      throw new Error(`Cant find send action ${actionKey} `);
    }

    const sendLaterMetadataValue = delay > 0 && {
      expiration: new Date(sendStartedAt + delay),
      isUndoSend: true,
      actionKey: actionKey,
    };

    // get the draft session, apply any last-minute edits and get the final draft.
    // We need to call `changes.commit` here to ensure the body of the draft is
    // completely saved and the user won't see old content briefly.
    const session = await this.sessionForClientId(headerMessageId);

    // Pasted files are read and copied asynchronously. Keep the composer alive until
    // every pending image has been added to the draft and inserted into the HTML body.
    await session.waitForPendingAttachmentWork();

    // Collect diagnostic context as we proceed so we can attach it to any error
    // report if the draft is not found at the end. This helps us understand which
    // code path was taken without adding overhead to the happy path.
    const diagnostics: Record<string, unknown> = {
      sessionExisted: !!this._draftSessions[headerMessageId],
      draftIdBeforeEnsure: session.draft()?.id,
      draftAccountIdBeforeEnsure: session.draft()?.accountId,
    };

    // move the draft to another account if necessary to match the from: field
    const accountIdBeforeEnsure = session.draft()?.accountId;
    try {
      if (session.draft()) {
        await session.ensureCorrectAccount();
      }
    } catch (error) {
      this._draftsSending[headerMessageId] = false;
      this.trigger({ headerMessageId });
      AppEnv.reportError(error);
      AppEnv.showErrorDialog(localized('Could not save the draft. Please try again.'));
      return;
    }
    diagnostics.ensureCorrectAccountChangedAccount =
      session.draft()?.accountId !== accountIdBeforeEnsure;
    diagnostics.draftIdAfterEnsure = session.draft()?.id;
    diagnostics.draftAccountIdAfterEnsure = session.draft()?.accountId;

    let draft: Message = session.draft();
    if (!draft) {
      this._draftsSending[headerMessageId] = false;
      this.trigger({ headerMessageId });
      return this._onUnexpectedNotFoundDuringSend(headerMessageId, {
        ...diagnostics,
        failedAt: 'session.draft() returned null after ensureCorrectAccount',
      });
    }

    // remove inline attachments that are no longer in the body
    const files = draft.files.filter((f) => {
      return !(f.contentId && !draft.body.includes(`cid:${f.contentId}`));
    });
    if (files.length !== draft.files.length) {
      session.changes.add({ files });
    }

    // attach send-later metadata if a send delay is enabled
    if (sendLaterMetadataValue) {
      session.changes.addPluginMetadata('send-later', sendLaterMetadataValue);
    }

    diagnostics.dirtyFieldsBeforeCommit = session.changes.dirtyFields();
    diagnostics.commitPromiseInFlight = !!(session.changes as any)._commitPromise;
    try {
      await session.changes.commit();
    } catch (error) {
      this._draftsSending[headerMessageId] = false;
      this.trigger({ headerMessageId });
      AppEnv.reportError(error);
      AppEnv.showErrorDialog(localized('Could not save the draft. Please try again.'));
      return;
    }
    diagnostics.dirtyFieldsAfterCommit = session.changes.dirtyFields();

    // ensureCorrectAccount / commit may assign this draft a new ID. To move forward
    // we need to have the final object with it's final ID.
    draft = await DatabaseStore.findBy<Message>(Message, {
      headerMessageId,
      accountId: session.draft().accountId,
      draft: true,
    }).include(Message.attributes.body);
    if (!draft) {
      this._draftsSending[headerMessageId] = false;
      this.trigger({ headerMessageId });
      return this._onUnexpectedNotFoundDuringSend(headerMessageId, {
        ...diagnostics,
        failedAt: 'DatabaseStore.findBy returned null after commit',
      });
    }

    // Directly update the message body cache so the user immediately sees
    // the new message text (and never old draft text or blank text) sending.
    await MessageBodyProcessor.updateCacheForMessage(draft);

    // At this point the message UI enters the sending state and the composer is unmounted.
    this.trigger({ headerMessageId });
    this._doneWithSession(session);

    // To be able to undo the send, we need to pretend that we added the send-later
    // metadata as it's own task so that the undo action is clear. We don't actually
    // want a separate SyncbackMetadataTask to be queued because a stray SyncbackDraftTask
    // could overwrite the metadata value back to null.
    if (sendLaterMetadataValue) {
      Actions.queueUndoOnlyTask(
        SyncbackMetadataTask.forSaving({
          pluginId: 'send-later',
          model: draft,
          value: sendLaterMetadataValue,
          undoValue: { expiration: null, isUndoSend: true },
        })
      );
    } else {
      // Immediately send the draft
      await sendAction.performSendAction({ draft });
    }

    if (AppEnv.isComposerWindow()) {
      AppEnv.close();
    }
  };

  _onUnexpectedNotFoundDuringSend = (
    headerMessageId?: string,
    diagnostics?: Record<string, unknown>
  ) => {
    const msg = localized(
      'Sorry, the draft you tried to send could not be found. Please try again.'
    );
    AppEnv.showErrorDialog(msg);
    const err = new Error('Could not find draft after finalizing session for sending.');
    // Pass diagnostics as `extra` — that's what buildEvent() in sentry-error-reporter.js
    // reads and puts into event.extra. Own properties on the error object are not forwarded.
    AppEnv.reportError(err, { headerMessageId, ...diagnostics });
  };

  _onSendDraftSuccess = ({ headerMessageId }) => {
    delete this._draftsSending[headerMessageId];
    this.trigger({ headerMessageId });
  };

  _onSendDraftFailed = ({ headerMessageId, threadId, errorMessage, errorDetail }) => {
    this._draftsSending[headerMessageId] = false;
    this.trigger({ headerMessageId });

    if (AppEnv.isMainWindow()) {
      // We delay so the view has time to update the restored draft. If we
      // don't delay the modal may come up in a state where the draft looks
      // like it hasn't been restored or has been lost.
      //
      // We also need to delay because the old draft window needs to fully
      // close. It takes windows currently (June 2016) 100ms to close by
      setTimeout(() => {
        const focusedThread = FocusedContentStore.focused('thread');
        if (threadId && focusedThread && focusedThread.id === threadId) {
          AppEnv.showErrorDialog(errorMessage, { detail: errorDetail });
        } else {
          Actions.composePopoutDraft(headerMessageId, { errorMessage, errorDetail });
        }
      }, 300);
    }
  };
}

export default new DraftStore();
