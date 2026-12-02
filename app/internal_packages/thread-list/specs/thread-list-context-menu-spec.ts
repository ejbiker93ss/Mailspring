import { Actions, Contact, DatabaseStore, Folder, Message, Thread } from 'summermail-exports';
import ThreadListContextMenu from '../lib/thread-list-context-menu';

describe('ThreadListContextMenu', () => {
  const sentFolder = new Folder({ role: 'sent' });
  const inboxFolder = new Folder({ role: 'inbox' });

  it('searches both directions for the address shown in the menu', () => {
    const ownAddress = new Contact({ email: 'me@example.com' });
    const otherAddress = new Contact({ email: 'contact@example.com' });
    spyOn(ownAddress, 'isMe').andReturn(true);
    spyOn(otherAddress, 'isMe').andReturn(false);
    spyOn(Actions, 'searchQuerySubmitted');
    const menu = new ThreadListContextMenu({ threadIds: ['thread-1'] });
    menu.threads = [new Thread({ participants: [ownAddress, otherAddress] })];

    const item = menu.findWithAddress();
    if (!item || !('click' in item)) throw new Error('Address search item is missing');
    expect(item.label).toBe('Search emails with contact@example.com');

    item.click();
    expect(Actions.searchQuerySubmitted).toHaveBeenCalledWith(
      'from:"contact@example.com" OR to:"contact@example.com"'
    );
  });

  it('uses the newest sent message when a newer received reply is in the conversation', async () => {
    const received = new Message({ id: 'incoming', folder: inboxFolder });
    const sent = new Message({ id: 'outgoing', folder: sentFolder });
    const earlier = new Message({ id: 'earlier-outgoing', folder: sentFolder });
    const order = jasmine.createSpy('order').andReturn(Promise.resolve([received, sent, earlier]));
    spyOn(DatabaseStore, 'findAll').andReturn({ order });
    spyOn(Actions, 'composeSendAgain');
    const menu = new ThreadListContextMenu({ threadIds: ['thread-1'] });
    menu.threads = [new Thread({ id: 'thread-1', folders: [sentFolder, inboxFolder] })];

    const item = await menu.sendAgainItem();
    if (!item || !('click' in item)) throw new Error('Send Again item is missing');
    expect(item.label).toBe('Send Again');
    expect(DatabaseStore.findAll).toHaveBeenCalledWith(Message, {
      threadId: 'thread-1',
      draft: false,
    });
    expect(order).toHaveBeenCalledWith(Message.attributes.date.descending());

    item.click();
    expect(Actions.composeSendAgain).toHaveBeenCalledWith({
      threadId: 'thread-1',
      messageId: 'outgoing',
    });
  });

  it('omits Send Again for received-only conversations and multiple selections', async () => {
    const received = new Thread({ id: 'incoming', folders: [inboxFolder] });
    const sent = new Thread({ id: 'outgoing', folders: [sentFolder] });
    const single = new ThreadListContextMenu({ threadIds: [received.id] });
    single.threads = [received];
    const multiple = new ThreadListContextMenu({ threadIds: [sent.id, received.id] });
    multiple.threads = [sent, received];

    expect(await single.sendAgainItem()).toBeNull();
    expect(await multiple.sendAgainItem()).toBeNull();
  });
});
