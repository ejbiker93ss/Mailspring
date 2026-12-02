import { DatabaseStore, SearchQueryParser } from 'summermail-exports';
import { SearchQuerySubscription } from '../lib/search-query-subscription';
import { compileFTSMatchQuery } from '../../../src/services/search/search-query-backend-local';
import ThreadListDataSource from '../../thread-list/lib/thread-list-data-source';

describe('SearchQuerySubscription matching messages', () => {
  it('delivers sorted search results to the thread list', () => {
    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andCallFake((sql: string) => {
      if (sql.startsWith('SELECT COUNT(*)')) return Promise.resolve([{ count: 1 }]);
      if (sql.includes('relevanceBand')) return Promise.resolve([{ id: 'thread-1' }]);
      if (sql.startsWith('SELECT `Thread`.`data`')) {
        return Promise.resolve([
          {
            data: JSON.stringify({
              __cls: 'Thread',
              id: 'thread-1',
              aid: 'account-1',
              subject: 'Orders',
            }),
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const subscription = new SearchQuerySubscription('orders', ['account-1'], {
      sortField: 'relevance',
      sortAscending: false,
      unreadOnly: false,
    });
    const source = new ThreadListDataSource(subscription);
    source.setRetainedRange({ start: 0, end: 30 });

    waitsFor(() => {
      advanceClock(50);
      return source.loaded();
    }, 'search results in the thread list');
    runs(() => {
      expect(source.count()).toBe(1);
      expect(source.get(0).subject).toBe('Orders');
      source.cleanup();
    });
  });

  it('compiles body-only queries against the indexed body field', () => {
    const match = compileFTSMatchQuery(SearchQueryParser.parse('body:"amount due"'));

    expect(match).toBe('(body : "amount due"*)');
  });

  it('retains the message that satisfied an exact sender search', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = ['account-1'];

    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andCallFake((sql: string) => {
      if (sql.startsWith('SELECT COUNT(*)')) {
        return Promise.resolve([{ count: 1 }]);
      }
      return Promise.resolve([
        {
          id: 'thread-1',
          matchingMessageId: 'message-2',
          exactMatches: 1,
          relevance: -1,
        },
      ]);
    });

    const result = await subscription._rankedSearchResults(
      SearchQueryParser.parse('from:"jerian.m@msseggs.com"')
    );

    expect(result.ids).toEqual(['thread-1']);
    expect(result.total).toBe(1);
    expect(result.matchingMessageIds.get('thread-1')).toBe('message-2');
    expect(querySpy.calls[0].args[0]).toContain('AS matchingMessageId');
  });

  it('matches sender names against message participants and sorts newest-first', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = ['account-1'];

    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andCallFake((sql: string) => {
      if (sql.startsWith('SELECT COUNT(*)')) {
        return Promise.resolve([{ count: 2 }]);
      }
      return Promise.resolve([]);
    });

    await subscription._rankedSearchResults(SearchQueryParser.parse('from:Kent'));

    const [rankSQL, values] = querySpy.calls[0].args;
    expect(rankSQL).toContain("json_extract(address.value, '$.name')");
    expect(rankSQL).toContain("json_extract(address.value, '$.email')");
    expect(rankSQL.indexOf('`Thread`.lastMessageReceivedTimestamp DESC')).toBeLessThan(
      rankSQL.indexOf('exactMatches DESC')
    );
    expect(values.filter((value) => value === 'kent').length).toBe(6);
  });

  it('matches recipient names across to, cc, and bcc participants', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = [];

    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andReturn(Promise.resolve([]));

    await subscription._rankedSearchResults(SearchQueryParser.parse('to:Kent'));

    const [rankSQL, values] = querySpy.calls[0].args;
    expect(rankSQL).toContain("json_each(strictMessage.data, '$.to')");
    expect(rankSQL).toContain("json_each(strictMessage.data, '$.cc')");
    expect(rankSQL).toContain("json_each(strictMessage.data, '$.bcc')");
    expect(values.filter((value) => value === 'kent').length).toBe(18);
  });

  it('looks up the same exact email across sender and recipient fields', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = [];

    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andReturn(Promise.resolve([]));

    await subscription._rankedSearchResults(
      SearchQueryParser.parse('from:"CONTACT@example.com" OR to:"contact@example.com"')
    );

    const [rankSQL, values] = querySpy.calls[0].args;
    for (const path of ['from', 'to', 'cc', 'bcc']) {
      expect(rankSQL).toContain(`json_each(strictMessage.data, '$.${path}')`);
    }
    expect(rankSQL).toContain("lower(json_extract(address.value, '$.email')) = ?");
    expect(values.filter((value) => value === 'contact@example.com').length).toBe(12);
  });

  it('sorts comparable matches newest-first while preserving stronger relevance bands', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = ['account-1'];

    const querySpy = (DatabaseStore as any)._query as jasmine.Spy;
    querySpy.andCallFake((sql: string) => {
      if (sql.startsWith('SELECT COUNT(*)')) {
        return Promise.resolve([{ count: 0 }]);
      }
      return Promise.resolve([]);
    });

    await subscription._rankedSearchResults(SearchQueryParser.parse('quarterly report'));

    const rankSQL = querySpy.calls[0].args[0];
    const bandOrder = rankSQL.indexOf('relevanceBand ASC');
    const dateOrder = rankSQL.indexOf('`Thread`.lastMessageReceivedTimestamp DESC');
    const rawRelevanceOrder = rankSQL.lastIndexOf('relevance ASC');
    expect(rankSQL).toContain('AS relevanceBand');
    expect(rankSQL).toContain('/ 4 AS INTEGER');
    expect(bandOrder).toBeGreaterThan(-1);
    expect(dateOrder).toBeGreaterThan(bandOrder);
    expect(rawRelevanceOrder).toBeGreaterThan(dateOrder);
  });

  it('falls back to chronological results when relevance ranking fails', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = ['account-1'];
    subscription._searchQuery = 'jerian';
    subscription._resultCount = null;
    subscription._matchingMessageIds = new Map([['old-thread', 'old-message']]);
    spyOn(subscription, '_rankedSearchResults').andReturn(
      Promise.reject(new Error('database disk image is malformed'))
    );
    spyOn(subscription, 'replaceQuery');

    await subscription.performLocalSearch();

    expect(subscription.replaceQuery).toHaveBeenCalled();
    expect(subscription._resultCount).toBe(null);
    expect(subscription._matchingMessageIds.size).toBe(0);
    expect(subscription.replaceQuery.calls[0].args[0].sql()).toContain(
      'ORDER BY `Thread`.`lastMessageReceivedTimestamp` DESC'
    );
  });

  it('generates a complete CASE expression for ranked result ordering', async () => {
    const subscription = Object.create(SearchQuerySubscription.prototype);
    subscription._accountIds = ['account-1'];
    subscription._searchQuery = 'jerian';
    subscription._resultCount = null;
    subscription._matchingMessageIds = new Map();
    spyOn(subscription, '_rankedSearchResults').andReturn(
      Promise.resolve({
        ids: ['thread-1', 'thread-2'],
        total: 2,
        matchingMessageIds: new Map(),
      })
    );
    spyOn(subscription, 'replaceQuery');

    await subscription.performLocalSearch();

    const sql = subscription.replaceQuery.calls[0].args[0].sql();
    expect(sql).toContain('ELSE 2 END) ASC');
  });
});
