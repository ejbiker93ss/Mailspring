import {
  Actions,
  AccountStore,
  Contact,
  DatabaseStore,
  DraftStore,
  Message,
} from 'summermail-exports';
import TaskQueue from '../../src/flux/stores/task-queue';
import { SyncbackDraftTask } from '../../src/flux/tasks/syncback-draft-task';
import { DestroyDraftTask } from '../../src/flux/tasks/destroy-draft-task';

describe('Opening and moving drafts between accounts', () => {
  const headerMessageId = 'account-switch-draft@example.test';
  const originalFrom = new Contact({ email: 'original@example.test' });
  const selectedFrom = new Contact({ email: 'selected@example.test' });
  const recipient = new Contact({ email: 'recipient@example.test' });

  function originalDraft() {
    return new Message({
      id: 'original-draft',
      accountId: 'original-account',
      headerMessageId,
      draft: true,
      body: '',
      from: [originalFrom],
      version: 1,
    });
  }

  afterEach(() => {
    const session = DraftStore._draftSessions[headerMessageId];
    if (session) DraftStore._doneWithSession(session);
  });

  it('opens the saved row even when a blank session from the original account still exists', async () => {
    DraftStore._createSession(headerMessageId, originalDraft());
    const saved = new Message({
      id: 'moved-draft',
      accountId: 'selected-account',
      headerMessageId,
      draft: true,
      from: [selectedFrom],
      to: [recipient],
      subject: 'Saved subject',
      body: '<p>Saved message</p>',
    });
    const include = jasmine.createSpy('include').andReturn(Promise.resolve(saved));
    spyOn(DatabaseStore, 'findBy').andReturn({ include });
    const openWindow = spyOn(AppEnv, 'newWindow');

    await DraftStore._onPopoutDraft(headerMessageId, { draftId: saved.id });

    expect(DatabaseStore.findBy).toHaveBeenCalledWith(Message, {
      id: saved.id,
      headerMessageId,
      draft: true,
    });
    expect(include).toHaveBeenCalledWith(Message.attributes.body);
    const opened = new Message({}).fromJSON(
      openWindow.mostRecentCall.args[0].windowProps.draftJSON
    );
    expect(opened.accountId).toBe('selected-account');
    expect(opened.from[0].email).toBe(selectedFrom.email);
    expect(opened.to[0].email).toBe(recipient.email);
    expect(opened.subject).toBe('Saved subject');
    expect(opened.body).toBe('<p>Saved message</p>');
  });

  it('saves before removing the original and keeps edits made during the move', async () => {
    const session = DraftStore._createSession(headerMessageId, originalDraft());
    spyOn(AccountStore, 'accountForEmail').andReturn({ id: 'selected-account' });
    let saved: Message;
    spyOn(DatabaseStore, 'findBy').andCallFake(() => Promise.resolve(saved));
    const queue = spyOn(Actions, 'queueTask');
    let finishSave: () => void;
    spyOn(TaskQueue, 'waitForPerformLocal').andCallFake((task) => {
      if (task instanceof SyncbackDraftTask && !saved) {
        return new Promise((resolve) => {
          finishSave = () => {
            saved = task.draft.clone();
            saved.id = 'moved-draft';
            saved.version = 1;
            resolve(task);
          };
        });
      }
      return Promise.resolve(task);
    });
    session.changes.add({
      from: [selectedFrom],
      to: [recipient],
      subject: 'Subject',
      body: 'Draft body',
      plaintext: true,
    });

    const move = session.ensureCorrectAccount();
    await Promise.resolve();
    const create = queue.mostRecentCall.args[0] as SyncbackDraftTask;
    expect(create.draft.accountId).toBe('selected-account');
    expect(create.draft.body).toBe('Draft body');
    expect(create.draft.plaintext).toBe(true);
    expect(create.draft.to[0].email).toBe(recipient.email);
    expect(queue.callCount).toBe(1);

    session.changes.add({ body: 'Edited during the move' });
    const save = session.changes.commit();
    finishSave();
    await Promise.all([move, save]);

    const destroy = queue.calls[1].args[0] as DestroyDraftTask;
    expect(destroy instanceof DestroyDraftTask).toBe(true);
    expect(destroy.messageIds).toEqual(['original-draft']);
    expect(destroy.accountId).toBe('original-account');
    expect(session.draft().id).toBe('moved-draft');
    expect(session.draft().from[0].email).toBe(selectedFrom.email);
    expect(queue.mostRecentCall.args[0].draft.body).toBe('Edited during the move');
    expect(queue.mostRecentCall.args[0].draft.accountId).toBe('selected-account');
  });

  it('retains the original draft and unsaved edits when the destination save fails', async () => {
    const session = DraftStore._createSession(headerMessageId, originalDraft());
    spyOn(AccountStore, 'accountForEmail').andReturn({ id: 'selected-account' });
    spyOn(DatabaseStore, 'findBy').andReturn(Promise.resolve(null));
    const queue = spyOn(Actions, 'queueTask');
    spyOn(TaskQueue, 'waitForPerformLocal').andReturn(Promise.resolve({ error: 'save failed' }));
    session.changes.add({ from: [selectedFrom], body: 'Preserve this edit' });

    let error: Error;
    try {
      await session.ensureCorrectAccount();
    } catch (failure) {
      error = failure;
    }

    expect(error?.message).toBe('Could not save the draft in the selected account.');
    expect(queue.callCount).toBe(1);
    expect(session.draft().id).toBe('original-draft');
    expect(session.draft().body).toBe('Preserve this edit');
    expect(session.changes.isDirty()).toBe(true);
  });
});
