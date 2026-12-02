import _ from 'underscore';
import {
  Actions,
  Thread,
  DatabaseStore,
  SearchQueryParser,
  ComponentRegistry,
  MutableQuerySubscription,
} from 'summermail-exports';
import LocalSearchQueryBackend, {
  compileFTSMatchQuery,
  hasAttachmentSearchTerms,
} from '../../../src/services/search/search-query-backend-local';
import { MailSortField, threadSortSQL } from '../../../src/services/mail-sort';
import { queryWithThreadListOptions } from '../../thread-list/lib/thread-list-query-options';
import {
  FromQueryExpression,
  OrQueryExpression,
  QueryExpression,
  ToQueryExpression,
} from '../../../src/services/search/search-query-ast';

type RankedSearchResult = {
  ids: string[];
  total: number;
  matchingMessageIds: Map<string, string>;
};

type AddressOperator = {
  paths: readonly string[];
  value: string;
  exactEmail: boolean;
};

const RELEVANCE_BAND_WIDTH = 4;
const RELEVANCE_HALF_WEIGHT_AGE_SECONDS = 30 * 24 * 60 * 60;

function recencyWeightedBandSQL(relevance: string) {
  // BM25 is negative: dividing by age weakens old matches toward zero.
  // Broad bands then favor the newest email among comparable matches.
  const ageSQL =
    "MAX(0, CAST(strftime('%s', 'now') AS REAL) - COALESCE(`Thread`.lastMessageReceivedTimestamp, 0))";
  return `CAST((${relevance} / (1.0 + ${ageSQL} / ${RELEVANCE_HALF_WEIGHT_AGE_SECONDS})) / ${RELEVANCE_BAND_WIDTH} AS INTEGER)`;
}

class RankedIdSortOrder {
  attr = Thread.attributes.lastMessageReceivedTimestamp;
  private _ids: string[];

  constructor(ids: string[]) {
    this._ids = ids;
  }

  orderBySQL(klass: typeof Thread) {
    const cases = this._ids
      .map((id, index) => `WHEN '${id.replace(/'/g, "''")}' THEN ${index}`)
      .join(' ');
    return `(CASE \`${klass.name}\`.\`id\` ${cases} ELSE ${this._ids.length} END) ASC`;
  }
}

function addressOperator(ast: QueryExpression): AddressOperator | null {
  if (ast instanceof OrQueryExpression) {
    const { e1, e2 } = ast;
    const from = e1 instanceof FromQueryExpression ? e1 : e2;
    const to = e1 instanceof ToQueryExpression ? e1 : e2;
    if (!(from instanceof FromQueryExpression) || !(to instanceof ToQueryExpression)) {
      return null;
    }
    const sender = addressOperator(from);
    const recipient = addressOperator(to);
    if (!sender?.exactEmail || sender.value !== recipient?.value) {
      return null;
    }
    return { ...sender, paths: [...sender.paths, ...recipient.paths] };
  }

  if (!(ast instanceof FromQueryExpression) && !(ast instanceof ToQueryExpression)) {
    return null;
  }
  const value = ast.text.token.s.trim().toLowerCase();
  if (!value) {
    return null;
  }
  return {
    paths: ast instanceof FromQueryExpression ? ['from'] : ['to', 'cc', 'bcc'],
    value,
    exactEmail: value.includes('@'),
  };
}

function jsonAddressMatchSQL(messageAlias: string, operator: AddressOperator) {
  return `(${operator.paths
    .map((path) => {
      const participantMatch = operator.exactEmail
        ? `lower(json_extract(address.value, '$.email')) = ?`
        : `(instr(lower(coalesce(json_extract(address.value, '$.name'), '')), ?) > 0 OR instr(lower(coalesce(json_extract(address.value, '$.email'), '')), ?) > 0)`;
      return `EXISTS (SELECT 1 FROM json_each(${messageAlias}.data, '$.${path}') address WHERE ${participantMatch})`;
    })
    .join(' OR ')})`;
}

function addressValues(operator: AddressOperator) {
  const valuesPerPath = operator.exactEmail ? 1 : 2;
  return Array(operator.paths.length * valuesPerPath).fill(operator.value);
}

export class SearchQuerySubscription extends MutableQuerySubscription<Thread> {
  _searchQuery: string;
  _accountIds: string[];
  _connections = [];
  _extDisposables = [];
  _searching = false;
  _resultCount: number | null = null;
  _matchingMessageIds = new Map<string, string>();
  _viewOptions: {
    sortField?: MailSortField;
    sortAscending?: boolean;
    unreadOnly?: boolean;
    starredOnly?: boolean;
  };

  constructor(
    searchQuery: string,
    accountIds: string[],
    options: SearchQuerySubscription['_viewOptions'] = {}
  ) {
    super(null, { emitResultSet: true });
    this._searchQuery = searchQuery;
    this._accountIds = accountIds;
    this._viewOptions = options;

    _.defer(() => this.performSearch());
  }

  replaceRange = () => {
    // TODO
  };

  _quickFilterSQL() {
    if (this._viewOptions?.unreadOnly) return 'AND `Thread`.unread > 0';
    if (this._viewOptions?.starredOnly) return 'AND `Thread`.starred > 0';
    return '';
  }

  performSearch() {
    this._searching = true;
    this.performLocalSearch();
    this.performExtensionSearch();
  }

  async performLocalSearch() {
    let dbQuery = DatabaseStore.findAll<Thread>(Thread);
    if (this._viewOptions?.unreadOnly) dbQuery = dbQuery.where({ unread: true });
    if (this._viewOptions?.starredOnly) dbQuery = dbQuery.where({ starred: true });
    if (this._accountIds.length === 1) {
      dbQuery = dbQuery.where({ accountId: this._accountIds[0] });
    } else if (this._accountIds.length > 1) {
      dbQuery = dbQuery.where(Thread.attributes.accountId.in(this._accountIds));
    }

    let parsedQuery: QueryExpression | null = null;
    try {
      parsedQuery = SearchQueryParser.parse(this._searchQuery);
    } catch (error) {
      console.info('Failed to parse local search query, falling back to generic query', error);
    }

    if (parsedQuery) {
      dbQuery = dbQuery.structuredSearch(parsedQuery);
      try {
        const ranked = await this._rankedSearchResults(parsedQuery);
        if (ranked) {
          this._resultCount = ranked.total;
          this._matchingMessageIds = ranked.matchingMessageIds;
          dbQuery = dbQuery.where({
            id: ranked.ids.length ? ranked.ids : ['__no_search_results__'],
          });
          if (ranked.ids.length) {
            dbQuery = dbQuery.order(new RankedIdSortOrder(ranked.ids) as any);
          }
        } else {
          this._resultCount = (await dbQuery.clone().count().background()) as unknown as number;
        }
      } catch (error) {
        console.warn('Search relevance ranking failed; using chronological results', error);
        this._resultCount = null;
        this._matchingMessageIds.clear();
      }
    } else {
      dbQuery = dbQuery.search(this._searchQuery);
      this._resultCount = (await dbQuery.clone().count().background()) as unknown as number;
    }
    dbQuery = dbQuery
      .background()
      .order(Thread.attributes.lastMessageReceivedTimestamp.descending())
      .limit(1000);

    if (this._viewOptions?.sortField && this._viewOptions.sortField !== 'relevance') {
      dbQuery = queryWithThreadListOptions(dbQuery, {
        isSent: false,
        sortField: this._viewOptions.sortField,
        sortAscending: !!this._viewOptions.sortAscending,
        unreadOnly: false,
      });
    }

    this.replaceQuery(dbQuery);
  }

  async _rankedSearchResults(parsedQuery: QueryExpression): Promise<RankedSearchResult | null> {
    const ftsQuery = compileFTSMatchQuery(parsedQuery);
    if (!ftsQuery) {
      return null;
    }
    if (hasAttachmentSearchTerms(parsedQuery)) {
      return this._rankedAttachmentSearchResults(parsedQuery, ftsQuery);
    }

    const operator = addressOperator(parsedQuery);
    const accountSQL = this._accountIds.length
      ? `AND \`Thread\`.\`accountId\` IN (${this._accountIds.map(() => '?').join(', ')})`
      : '';
    const strictMessageSQL = operator
      ? `AND EXISTS (SELECT 1 FROM \`Message\` strictMessage WHERE strictMessage.threadId = \`Thread\`.id AND ${jsonAddressMatchSQL(
          'strictMessage',
          operator
        )})`
      : '';
    const matchCountSQL = operator
      ? `(SELECT COUNT(*) FROM \`Message\` matchedMessage WHERE matchedMessage.threadId = \`Thread\`.id AND ${jsonAddressMatchSQL(
          'matchedMessage',
          operator
        )})`
      : '0';
    const matchingMessageIdSQL = operator
      ? `(SELECT matchedMessage.id FROM \`Message\` matchedMessage WHERE matchedMessage.threadId = \`Thread\`.id AND ${jsonAddressMatchSQL(
          'matchedMessage',
          operator
        )} ORDER BY matchedMessage.date DESC LIMIT 1)`
      : 'NULL';
    const unreadSQL = this._quickFilterSQL();
    const fromAndWhere = `FROM \`ThreadSearch\` JOIN \`Thread\` ON \`Thread\`.id = \`ThreadSearch\`.content_id WHERE \`ThreadSearch\` MATCH ? ${accountSQL} ${strictMessageSQL} ${unreadSQL}`;

    const rankValues = [
      ...(operator ? addressValues(operator) : []),
      ...(operator ? addressValues(operator) : []),
      ftsQuery,
      ...this._accountIds,
      ...(operator ? addressValues(operator) : []),
    ];
    const countValues = [
      ftsQuery,
      ...this._accountIds,
      ...(operator ? addressValues(operator) : []),
    ];
    // ThreadSearch columns are subject, to, from, body, categories, and content_id.
    // Favor intent-bearing metadata over incidental body text; content_id is unindexed.
    const bm25SQL = 'bm25(`ThreadSearch`, 12, 6, 8, 1, 3, 0)';
    const relevanceBandSQL = recencyWeightedBandSQL(bm25SQL);
    // A fielded participant search is a mailbox lookup, not a relevance search.
    // Match Outlook's expected behavior by showing the newest matching thread first.
    // Generic text searches still use relevance bands, with recency inside each band.
    const relevanceOrderSQL = operator
      ? '`Thread`.lastMessageReceivedTimestamp DESC, exactMatches DESC, relevanceBand ASC, relevance ASC'
      : 'relevanceBand ASC, `Thread`.lastMessageReceivedTimestamp DESC, relevance ASC';
    const orderSQL =
      this._viewOptions?.sortField && this._viewOptions.sortField !== 'relevance'
        ? threadSortSQL(this._viewOptions.sortField, !!this._viewOptions.sortAscending)
        : relevanceOrderSQL;
    const rankSQL = `SELECT \`ThreadSearch\`.content_id AS id, ${matchingMessageIdSQL} AS matchingMessageId, ${bm25SQL} AS relevance, ${relevanceBandSQL} AS relevanceBand, ${matchCountSQL} AS exactMatches ${fromAndWhere} ORDER BY ${orderSQL} LIMIT 1000`;
    const countSQL = `SELECT COUNT(*) AS count ${fromAndWhere}`;

    const [rows, countRows] = await Promise.all([
      (DatabaseStore as any)._query(rankSQL, rankValues, true),
      (DatabaseStore as any)._query(countSQL, countValues, true),
    ]);
    return {
      ids: rows.map((row) => row.id),
      total: Number(countRows[0]?.count || 0),
      matchingMessageIds: new Map(
        rows.filter((row) => row.matchingMessageId).map((row) => [row.id, row.matchingMessageId])
      ),
    };
  }

  matchingMessageIdForThread(threadId: string) {
    return this._matchingMessageIds.get(threadId) || null;
  }

  async _rankedAttachmentSearchResults(
    parsedQuery: QueryExpression,
    ftsQuery: string
  ): Promise<RankedSearchResult> {
    const where = new LocalSearchQueryBackend('Thread').compile(parsedQuery);
    const accountSQL = this._accountIds.length
      ? `AND \`Thread\`.accountId IN (${this._accountIds.map(() => '?').join(', ')})`
      : '';
    const unreadSQL = this._quickFilterSQL();
    const fromAndWhere = `FROM \`Thread\` WHERE ${where} ${accountSQL} ${unreadSQL}`;
    const countSQL = `SELECT COUNT(*) AS count ${fromAndWhere}`;
    // Keep BM25 on its own FTS cursor. The non-flattened subquery computes mail
    // scores once; attachment-only and cross-source matches receive a neutral score.
    const rankedMail = `LEFT JOIN (
      SELECT content_id, bm25(ThreadSearch, 12, 6, 8, 1, 3, 0) AS relevance
      FROM ThreadSearch WHERE ThreadSearch MATCH ? LIMIT -1 OFFSET 0
    ) mailRank ON mailRank.content_id = \`Thread\`.id`;
    const relevance = 'COALESCE(mailRank.relevance, 0)';
    const order =
      this._viewOptions?.sortField && this._viewOptions.sortField !== 'relevance'
        ? threadSortSQL(this._viewOptions.sortField, !!this._viewOptions.sortAscending)
        : 'relevanceBand ASC, `Thread`.lastMessageReceivedTimestamp DESC, relevance ASC';
    const rankSQL = `SELECT \`Thread\`.id, NULL AS matchingMessageId,
      ${relevance} AS relevance, ${recencyWeightedBandSQL(relevance)} AS relevanceBand
      FROM \`Thread\` ${rankedMail} WHERE ${where} ${accountSQL} ${unreadSQL}
      ORDER BY ${order} LIMIT 1000`;
    const [rows, counts] = await Promise.all([
      (DatabaseStore as any)._query(rankSQL, [ftsQuery, ...this._accountIds], true),
      (DatabaseStore as any)._query(countSQL, this._accountIds, true),
    ]);
    return {
      ids: rows.map((row) => row.id),
      total: Number(counts[0]?.count || 0),
      matchingMessageIds: new Map(),
    };
  }

  _createResultAndTrigger() {
    super._createResultAndTrigger();
    if (this._searching) {
      this._searching = false;
      Actions.searchCompleted(this._resultCount);
    }
  }

  _handleQueryError(error: Error) {
    console.error('Search query failed', error);
    if (this._searching) {
      this._searching = false;
      Actions.searchCompleted(null);
    }
  }

  _addThreadIdsToSearch(ids: string[] = []) {
    const currentResults = this._set && this._set.ids().length > 0;
    let searchIds = ids;
    if (currentResults) {
      const currentResultIds = this._set.ids();
      searchIds = [...new Set(currentResultIds.concat(ids))];
    }
    const dbQuery = DatabaseStore.findAll<Thread>(Thread)
      .where({ id: searchIds })
      .order(Thread.attributes.lastMessageReceivedTimestamp.descending());
    this.replaceQuery(dbQuery);
  }

  performRemoteSearch() {
    // TODO: Perform IMAP search here.
    //
    // This is temporarily disabled because we support Gmail's
    // advanced syntax locally (eg: in: inbox, is:unread), and
    // search message bodies, so local search is pretty much
    // good enough for v1. Come back and implement this soon!
    //
  }

  performExtensionSearch() {
    const searchExtensions = ComponentRegistry.findComponentsMatching({
      role: 'SearchBarResults',
    });

    this._extDisposables = searchExtensions.map((ext) => {
      return ext.observeThreadIdsForQuery(this._searchQuery).subscribe((ids = []) => {
        const allIds = ids.flat().filter(Boolean);
        if (allIds.length === 0) return;
        this._addThreadIdsToSearch(allIds);
      });
    });
  }

  onLastCallbackRemoved() {
    this._connections.forEach((conn) => conn.end());
    this._extDisposables.forEach((disposable) => disposable.dispose());
  }
}

export default SearchQuerySubscription;
