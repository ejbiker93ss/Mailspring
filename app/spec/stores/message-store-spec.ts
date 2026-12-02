import { Thread } from '../../src/flux/models/thread';
import { Folder } from '../../src/flux/models/folder';
import { Label } from '../../src/flux/models/label';
import { Message } from '../../src/flux/models/message';
import { File } from '../../src/flux/models/file';
import FocusedContentStore from '../../src/flux/stores/focused-content-store';
import FocusedPerspectiveStore from '../../src/flux/stores/focused-perspective-store';
import { MessageStore } from '../../src/flux/stores/message-store';
import DatabaseStore from '../../src/flux/stores/database-store';
import { ChangeUnreadTask } from '../../src/flux/tasks/change-unread-task';
import * as Actions from '../../src/flux/actions';
import { AccountStore } from '../../src/flux/stores/account-store';

const testThread = new Thread({ id: '123', accountId: TEST_ACCOUNT_ID });
const testMessage1 = new Message({
  folder: new Folder({ role: 'all' }),
  id: 'a',
  body: '123',
  files: [],
  accountId: TEST_ACCOUNT_ID,
});
const testMessage2 = new Message({
  folder: new Folder({ role: 'all' }),
  id: 'b',
  body: '123',
  files: [],
  accountId: TEST_ACCOUNT_ID,
});
const testMessage3 = new Message({
  folder: new Folder({ role: 'all' }),
  id: 'c',
  body: '123',
  files: [],
  accountId: TEST_ACCOUNT_ID,
});

describe('MessageStore', function () {
  describe('repairing SmarterMail malformed bodies', function () {
    beforeEach(function () {
      spyOn(Actions, 'fetchBodies');
      spyOn(AccountStore, 'accountForId').andReturn({
        provider: 'smartermail',
        settings: { smartermail_server: 'https://example.invalid' },
      });
    });

    it('refetches escaped documents even when already marked as HTML', function () {
      const escaped = new Message({
        id: 'escaped',
        plaintext: false,
        body: '&lt;!DOCTYPE html&gt;&lt;html&gt;&lt;body&gt;Offer&lt;/body&gt;&lt;/html&gt;',
      });
      const escapedFragment = new Message({
        id: 'escaped-fragment',
        plaintext: false,
        body: '&lt;div dir="auto"&gt;&lt;span&gt;Thank you&lt;/span&gt;&lt;/div&gt;',
      });
      const bare = new Message({ id: 'bare', plaintext: true, body: '<html>Offer</html>' });
      const healthy = new Message({ id: 'healthy', plaintext: false, body: '<html>Offer</html>' });
      const literal = new Message({
        id: 'literal',
        plaintext: true,
        body: 'Use &lt;html&gt; here.',
      });

      MessageStore._fetchMissingBodies([escaped, escapedFragment, bare, healthy, literal]);

      expect(Actions.fetchBodies).toHaveBeenCalledWith([escaped, escapedFragment, bare]);
    });

    it('refetches cached escaped HTML behind a UTF-8 marker', function () {
      const escaped = new Message({
        id: 'bom-escaped',
        plaintext: false,
        body: '\uFEFF&lt;!DOCTYPE html&gt;\r\n&lt;html&gt;&lt;body&gt;Invoice&lt;/body&gt;&lt;/html&gt;',
      });
      const healthy = new Message({
        id: 'bom-html',
        plaintext: false,
        body: '\uFEFF<!DOCTYPE html><html><body>Invoice</body></html>',
      });
      MessageStore._fetchMissingBodies([escaped, healthy]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([escaped]);
    });

    it('bounds failed repair retries and retries after the cooldown', function () {
      const escaped = new Message({
        id: 'escaped',
        body: '&lt;html&gt;Offer&lt;/html&gt;',
        smHtmlRepairAttempt: Date.now() / 1000,
      });
      MessageStore._fetchMissingBodies([escaped]);
      expect(Actions.fetchBodies).not.toHaveBeenCalled();

      escaped.smHtmlRepairAttempt -= 16 * 60;
      MessageStore._fetchMissingBodies([escaped]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([escaped]);
    });

    it('refetches cached sent mail with missing recipients after the cooldown', function () {
      const sent = new Message({
        id: 'sent',
        folder: new Folder({ role: 'sent' }),
        body: 'Already cached',
        smHtmlRepairAttempt: Date.now() / 1000,
      });
      const addressed = new Message({}).fromJSON({
        id: 'addressed',
        folder: { role: 'sent' },
        cc: [{ email: 'recipient@example.com' }],
      });
      addressed.body = sent.body;
      const inbox = new Message({
        id: 'inbox',
        body: sent.body,
        folder: new Folder({ role: 'inbox' }),
      });

      MessageStore._fetchMissingBodies([sent, addressed, inbox]);
      expect(Actions.fetchBodies).not.toHaveBeenCalled();

      sent.smHtmlRepairAttempt -= 16 * 60;
      MessageStore._fetchMissingBodies([sent, addressed, inbox]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([sent]);
    });

    it('repairs bare hexadecimal MIME boundaries and bounds failed retries', function () {
      const boundary = new Message({ id: 'boundary', body: '0000000000009ba7be065df4973d--' });
      const legacy = new Message({ id: 'legacy', body: '_006_example_boundary--' });
      const coolingDown = new Message({
        id: 'cooldown',
        body: boundary.body,
        smHtmlRepairAttempt: Date.now() / 1000,
      });
      const literal = new Message({ id: 'literal', body: 'See 0000000000009ba7be065df4973d--' });

      MessageStore._fetchMissingBodies([boundary, legacy, coolingDown, literal]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([boundary, legacy]);
    });

    it('repairs numbered MIME boundaries without refetching literal content', function () {
      const body = 'b1_714a42de12769362a3cd95f6c67c147e--';
      const boundary = new Message({ id: 'numbered', body });
      const recent = new Message({ id: 'recent', body, smHtmlRepairAttempt: Date.now() / 1000 });
      const literal = new Message({ id: 'literal', body: 'See ' + body });
      const healthy = new Message({ id: 'healthy', body: '<p>' + body + '</p>' });
      MessageStore._fetchMissingBodies([boundary, recent, literal, healthy]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([boundary]);

      recent.smHtmlRepairAttempt -= 16 * 60;
      MessageStore._fetchMissingBodies([recent]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([recent]);
    });

    it('repairs cached equals-padded numeric boundaries after the cooldown', function () {
      const boundary = new Message({
        id: 'numeric',
        body: '===============2440510202301742514==--',
      });
      const recent = new Message({
        id: 'recent',
        body: boundary.body,
        smHtmlRepairAttempt: Date.now() / 1000,
      });
      const literal = new Message({ id: 'literal', body: `See ${boundary.body}` });
      MessageStore._fetchMissingBodies([boundary, recent, literal]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([boundary]);

      recent.smHtmlRepairAttempt -= 16 * 60;
      MessageStore._fetchMissingBodies([recent]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([recent]);
    });

    it('leaves other providers and SmarterMail IMAP accounts alone', function () {
      const escaped = new Message({ id: 'escaped', body: '&lt;html&gt;Offer&lt;/html&gt;' });
      const boundary = new Message({ id: 'boundary', body: '0000000000009ba7be065df4973d--' });
      for (const account of [
        { provider: 'imap', settings: {} },
        { provider: 'smartermail', settings: {} },
        null,
      ]) {
        (AccountStore.accountForId as jasmine.Spy).andReturn(account);
        MessageStore._fetchMissingBodies([escaped, boundary]);
      }
      expect(Actions.fetchBodies).not.toHaveBeenCalled();
    });
  });

  describe('recovering attachment names', function () {
    beforeEach(function () {
      spyOn(Actions, 'fetchBodies');
      MessageStore._attachmentNameRepairIds = new Set<string>();
    });

    it('refetches an unnamed attachment once per session', function () {
      const unnamed = new Message({
        id: 'unnamed-attachment',
        body: '<p>Hi</p>',
        files: [
          new File({
            id: 'f1',
            filename: 'Unnamed Attachment',
            contentType: 'application/octet-stream',
          }),
        ],
      });
      const named = new Message({
        id: 'named-attachment',
        body: '<p>Hi</p>',
        files: [new File({ id: 'f2', filename: 'report.xlsx' })],
      });
      const inlineImage = new Message({
        id: 'inline-image',
        body: '<p>Hi</p>',
        files: [new File({ id: 'f3', filename: '', contentId: 'image001' })],
      });

      MessageStore._fetchMissingBodies([unnamed, named, inlineImage]);
      expect(Actions.fetchBodies).toHaveBeenCalledWith([unnamed]);

      (Actions.fetchBodies as unknown as jasmine.Spy).reset();
      MessageStore._fetchMissingBodies([unnamed]);
      expect(Actions.fetchBodies).not.toHaveBeenCalled();
    });
  });

  describe('repairing SmarterMail blocked-image bodies', function () {
    const blockedBody = '<html><img src="https://mail.example.com/interface/img/s.png"></html>';

    beforeEach(function () {
      spyOn(Actions, 'fetchBodies');
    });

    it('refetches cached spacer HTML alongside missing bodies, not healthy messages', function () {
      const blocked = new Message({ id: 'blocked', body: blockedBody });
      const missing = new Message({ id: 'missing', body: null });
      const healthy = new Message({
        id: 'healthy',
        body: '<img src="https://example.com/logo.png">',
      });

      MessageStore._fetchMissingBodies([blocked, missing, healthy]);

      expect(Actions.fetchBodies).toHaveBeenCalledWith([blocked, missing]);
    });

    it('does not repeatedly refetch a failed image repair during its cooldown', function () {
      const blocked = new Message({
        id: 'blocked',
        body: blockedBody,
        smImageRepairAttempt: Date.now() / 1000,
      });

      MessageStore._fetchMissingBodies([blocked]);

      expect(Actions.fetchBodies).not.toHaveBeenCalled();
    });

    it('retries an unresolved image repair after the cooldown', function () {
      const blocked = new Message({
        id: 'blocked',
        body: blockedBody,
        smImageRepairAttempt: Date.now() / 1000 - 16 * 60,
      });

      MessageStore._fetchMissingBodies([blocked]);

      expect(Actions.fetchBodies).toHaveBeenCalledWith([blocked]);
    });

    it('does not mistake a link to the spacer for a blocked image', function () {
      MessageStore._fetchMissingBodies([
        new Message({ id: 'link', body: '<a href="/interface/img/s.png">Link</a>' }),
      ]);

      expect(Actions.fetchBodies).not.toHaveBeenCalled();
    });
  });

  describe('when a search result identifies a matching message', function () {
    beforeEach(function () {
      MessageStore._thread = testThread;
      MessageStore._items = [testMessage1, testMessage2, testMessage3];
      MessageStore._itemsExpanded = { c: 'default' };
      MessageStore._searchFocus = undefined;
      spyOn(MessageStore, '_fetchExpandedAttachments');
    });

    afterEach(function () {
      MessageStore._searchFocus = undefined;
      MessageStore._thread = null;
      MessageStore._items = [];
      MessageStore._itemsExpanded = {};
      MessageStore._showingHiddenItems = false;
    });

    it('expands and exposes the matching message', function () {
      MessageStore._onFocusMessageInThread({ threadId: testThread.id, messageId: 'a' });

      expect(MessageStore.itemsExpandedState().a).toBe('explicit');
      expect(MessageStore.focusedMessageId()).toBe('a');
    });

    it('keeps a target pending until its thread is loaded', function () {
      MessageStore._onFocusMessageInThread({ threadId: 'later', messageId: 'message-later' });

      expect(MessageStore.focusedMessageId()).toBeUndefined();
      expect(MessageStore.itemsExpandedState().a).toBeUndefined();
      expect(MessageStore._searchFocus.threadId).toBe('later');
      expect(MessageStore._searchFocus.messageId).toBe('message-later');
      expect(typeof MessageStore._searchFocus.requestId).toBe('number');
    });

    it('reveals a matching message that the current folder would normally hide', function () {
      const hiddenMessage = new Message({
        id: 'hidden',
        folder: new Folder({ role: 'trash' }),
        files: [],
        accountId: TEST_ACCOUNT_ID,
      } as any);
      MessageStore._items = [...MessageStore._items, hiddenMessage];
      MessageStore._showingHiddenItems = false;
      spyOn(FocusedPerspectiveStore, 'current').andReturn({
        categoriesSharedRole: () => 'inbox',
      });

      MessageStore._onFocusMessageInThread({
        threadId: testThread.id,
        messageId: hiddenMessage.id,
      });

      expect(MessageStore._showingHiddenItems).toBe(true);
      expect(MessageStore.itemsExpandedState().hidden).toBe('explicit');
    });
  });

  describe('when the receiving focus changes from the FocusedContentStore', function () {
    beforeEach(function () {
      if (MessageStore._onFocusChangedTimer) {
        clearTimeout(MessageStore._onFocusChangedTimer);
        MessageStore._onFocusChangedTimer = null;
      }
      spyOn(MessageStore, '_onApplyFocusChange');
    });

    afterEach(function () {
      if (MessageStore._onFocusChangedTimer) {
        clearTimeout(MessageStore._onFocusChangedTimer);
        MessageStore._onFocusChangedTimer = null;
      }
    });

    describe('if no change has happened in the last 100ms', () =>
      it('should apply immediately', function () {
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect(MessageStore._onApplyFocusChange).toHaveBeenCalled();
      }));

    describe('if a change has happened in the last 100ms', function () {
      it('should not apply immediately', function () {
        const noop = () => {};
        MessageStore._onFocusChangedTimer = setTimeout(noop, 100);
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect(MessageStore._onApplyFocusChange).not.toHaveBeenCalled();
      });

      it('should apply 100ms after the last focus change and reset', function () {
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect((MessageStore._onApplyFocusChange as jasmine.Spy).callCount).toBe(1);
        advanceClock(50);
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect((MessageStore._onApplyFocusChange as jasmine.Spy).callCount).toBe(1);
        advanceClock(50);
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect((MessageStore._onApplyFocusChange as jasmine.Spy).callCount).toBe(1);
        advanceClock(150);
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect((MessageStore._onApplyFocusChange as jasmine.Spy).callCount).toBe(3);
        advanceClock(150);
        FocusedContentStore.trigger({
          impactsCollection(c) {
            return true;
          },
        });
        expect((MessageStore._onApplyFocusChange as jasmine.Spy).callCount).toBe(5);
      });
    });
  });

  describe('items', function () {
    beforeEach(function () {
      MessageStore._showingHiddenItems = false;
      MessageStore._items = [
        new Message({
          folder: new Folder({ role: 'trash' }),
          labels: [new Label({ path: 'bla' })],
        } as any),
        new Message({
          folder: new Folder({ role: 'all' }),
          labels: [new Label({ role: 'inbox' })],
        } as any),
        new Message({
          folder: new Folder({ role: 'spam' }),
          labels: [new Label({ path: 'bla' })],
        } as any),
        new Message({ folder: new Folder({ role: 'all' }), labels: [] } as any),
        new Message({ folder: new Folder({ role: 'all' }), labels: [], draft: true } as any),
      ];
    });

    describe('when showing hidden items', () =>
      it('should return the entire items array', function () {
        MessageStore._showingHiddenItems = true;
        expect(MessageStore.items().length).toBe(5);
      }));

    describe('when in trash or spam', () =>
      it('should show only the message which are in trash or spam, and drafts', function () {
        spyOn(FocusedPerspectiveStore, 'current').andReturn({
          categoriesSharedRole: () => 'trash',
        });
        expect(MessageStore.items()).toEqual([
          MessageStore._items[0],
          MessageStore._items[2],
          MessageStore._items[4],
        ]);
      }));

    describe('when in another folder', () =>
      it('should hide all of the messages which are in trash or spam', function () {
        spyOn(FocusedPerspectiveStore, 'current').andReturn({
          categoriesSharedRole: () => 'inbox',
        });
        expect(MessageStore.items()).toEqual([
          MessageStore._items[1],
          MessageStore._items[3],
          MessageStore._items[4],
        ]);
      }));
  });

  describe('when applying focus changes', function () {
    beforeEach(function () {
      (MessageStore as any)._lastLoadedThreadId = null;

      this.focus = null;
      spyOn(FocusedContentStore, 'focused').andCallFake((collection) => {
        if (collection === 'thread') {
          return this.focus;
        } else {
          return null;
        }
      });

      spyOn(FocusedContentStore, 'focusedId').andCallFake((collection) => {
        if (collection === 'thread') {
          return this.focus != null ? this.focus.id : undefined;
        } else {
          return null;
        }
      });

      spyOn(DatabaseStore, 'findAll').andCallFake(function () {
        return {
          include() {
            return this;
          },
          where() {
            return this;
          },
          then(callback) {
            return callback([testMessage1, testMessage2]);
          },
        };
      });
    });

    it('should retrieve the focused thread', function () {
      this.focus = testThread;
      MessageStore._thread = null;
      MessageStore._onApplyFocusChange();
      expect(DatabaseStore.findAll).toHaveBeenCalled();
      expect((DatabaseStore.findAll as jasmine.Spy).mostRecentCall.args[0]).toBe(Message);
    });

    describe('when the thread is already focused', () =>
      it('should do nothing', function () {
        this.focus = testThread;
        MessageStore._thread = this.focus;
        MessageStore._onApplyFocusChange();
        expect(DatabaseStore.findAll).not.toHaveBeenCalled();
      }));

    describe('when the thread is unread', function () {
      beforeEach(function () {
        this.focus = null;
        MessageStore._onApplyFocusChange();
        testThread.unread = true;
        spyOn(Actions, 'queueTask');
        spyOn(AppEnv.config, 'get').andCallFake((key) => {
          if (key === 'core.reading.markAsReadDelay') {
            return 600;
          }
        });
      });

      it('should queue a task to mark the thread as read', function () {
        this.focus = testThread;
        MessageStore._onApplyFocusChange();
        advanceClock(500);
        expect(Actions.queueTask).not.toHaveBeenCalled();
        advanceClock(500);
        expect(Actions.queueTask).toHaveBeenCalled();
        expect(
          (Actions.queueTask as unknown as jasmine.Spy).mostRecentCall.args[0] instanceof
            ChangeUnreadTask
        ).toBe(true);
      });

      it('should not queue a task to mark the thread as read if the thread is no longer selected 500msec later', function () {
        this.focus = testThread;
        MessageStore._onApplyFocusChange();
        advanceClock(500);
        expect(Actions.queueTask).not.toHaveBeenCalled();
        this.focus = null;
        MessageStore._onApplyFocusChange();
        advanceClock(500);
        expect(Actions.queueTask).not.toHaveBeenCalled();
      });

      it('should not re-mark the thread as read when made unread', function () {
        this.focus = testThread;
        testThread.unread = false;
        MessageStore._onApplyFocusChange();
        advanceClock(500);
        expect(Actions.queueTask).not.toHaveBeenCalled();

        // This simulates a DB change or some attribute changing on the
        // thread.
        testThread.unread = true;
        MessageStore._fetchFromCache();
        advanceClock(500);
        expect(Actions.queueTask).not.toHaveBeenCalled();
      });
    });
  });

  describe('when toggling expansion of all messages', function () {
    beforeEach(function () {
      MessageStore._items = [testMessage1, testMessage2, testMessage3];
      spyOn(MessageStore, '_fetchExpandedAttachments');
    });

    it('should expand all when at default state', function () {
      MessageStore._itemsExpanded = { c: 'default' };
      Actions.toggleAllMessagesExpanded();
      expect(MessageStore._itemsExpanded).toEqual({ a: 'explicit', b: 'explicit', c: 'explicit' });
    });

    it('should expand all when at least one item is collapsed', function () {
      MessageStore._itemsExpanded = { b: 'explicit', c: 'explicit' };
      Actions.toggleAllMessagesExpanded();
      expect(MessageStore._itemsExpanded).toEqual({ a: 'explicit', b: 'explicit', c: 'explicit' });
    });

    it('should collapse all except the latest message when all expanded', function () {
      MessageStore._itemsExpanded = { a: 'explicit', b: 'explicit', c: 'explicit' };
      Actions.toggleAllMessagesExpanded();
      expect(MessageStore._itemsExpanded).toEqual({ c: 'explicit' });
    });
  });
});
