const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = createRequire(path.join(__dirname, '../app/package.json'))('react');

function load(file, dependencies, globals = {}) {
  const filename = path.join(__dirname, '../app/internal_packages/message-list/lib', file);
  const { outputText, diagnostics } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  assert.equal(diagnostics.length, 0);
  const exports = {};
  vm.runInNewContext(
    outputText,
    {
      exports,
      AbortController,
      Buffer,
      URL,
      setTimeout,
      clearTimeout,
      require: (name) => dependencies[name] || {},
      ...globals,
    },
    { filename }
  );
  return exports;
}

function client(replies, { setTimeout: schedule = setTimeout } = {}) {
  const requests = [];
  const reads = [];
  const { askMailAssistant } = load(
    'openai-mail-assistant-client.ts',
    {
      https: {
        request(_options, receive) {
          const request = new EventEmitter();
          request.destroy = (error) => {
            request.emit('error', error);
            request.emit('close');
          };
          request.write = (body) => requests.push(JSON.parse(body));
          request.end = () =>
            queueMicrotask(() => {
              const reply = replies[requests.length - 1];
              if (reply === 'hang') return;
              const response = new EventEmitter();
              response.statusCode = 200;
              response.setEncoding = () => {};
              receive(response);
              response.complete = reply !== 'disconnect';
              if (response.complete) {
                response.emit('data', JSON.stringify(reply));
                response.emit('end');
              }
              response.emit('close');
              request.emit('close');
            });
          return request;
        },
      },
      './mcp-mail-assistant-client': {
        isMailboxReadTool: (name) => name === 'search_mail',
        callMailboxReadTool: async (name) => {
          reads.push(name);
          return '[]';
        },
      },
      './mail-assistant-system-prompt': { buildMailAssistantInstructions: () => 'Instructions' },
      './mail-assistant-email-links': { linkMailAssistantEmailReferences: (text) => text },
      'summermail-exports': { localized: (text) => text },
    },
    { setTimeout: schedule }
  );
  return {
    requests,
    reads,
    ask: (options) =>
      askMailAssistant({
        apiKey: 'fake',
        model: 'fixture',
        messages: [{ role: 'user', content: 'Find mail' }],
        ...options,
      }),
  };
}

const read = { type: 'function_call', call_id: 'lookup', name: 'search_mail', arguments: '{}' };
const draft = {
  type: 'function_call',
  call_id: 'draft',
  name: 'create_email_draft',
  arguments: '{}',
};

test('empty provider reply and disconnected response both reject', async () => {
  await assert.rejects(client([{ output: [] }]).ask(), /returned no reply/);
  await assert.rejects(client(['disconnect']).ask(), /closed before the reply finished/);
  await assert.rejects(
    client(['hang'], {
      setTimeout: (callback) => setTimeout(callback, 0),
    }).ask(),
    /took too long/
  );
});

test('mixed lookups and action proposals get matching tool outputs without executing the action', async () => {
  const conversation = client([{ output: [read, draft] }, { output: [draft] }]);
  const reply = await conversation.ask();
  assert.deepEqual(conversation.reads, ['search_mail']);
  const toolResults = conversation.requests[1].input.slice(-2);
  assert.deepEqual(
    toolResults.map((item) => item.call_id),
    ['lookup', 'draft']
  );
  assert.match(toolResults[1].output, /Not executed/);
  assert.equal(reply.toolCalls[0].name, 'create_email_draft');
});

test('compatible providers get one assistant tool-call message followed by both results', async () => {
  const toolCall = (id) => ({ id, function: { name: 'search_mail', arguments: '{}' } });
  const conversation = client([
    { choices: [{ message: { tool_calls: [toolCall('first'), toolCall('second')] } }] },
    { choices: [{ message: { content: 'Found two results.' } }] },
  ]);
  assert.equal((await conversation.ask({ provider: 'deepseek' })).text, 'Found two results.');
  const followup = conversation.requests[1].messages.slice(-3);
  assert.deepEqual(
    followup.map(({ role }) => role),
    ['assistant', 'tool', 'tool']
  );
  assert.deepEqual(
    followup[0].tool_calls.map(({ id }) => id),
    ['first', 'second']
  );
  assert.deepEqual(
    followup.slice(1).map(({ tool_call_id }) => tool_call_id),
    ['first', 'second']
  );
});

test('the last lookup can still produce a reply, but further lookups are bounded', async () => {
  const lookups = Array.from({ length: 6 }, () => ({ output: [read] }));
  const conversation = client([
    ...lookups,
    {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Found it.' }] }],
    },
  ]);
  assert.equal((await conversation.ask()).text, 'Found it.');
  assert.equal(conversation.reads.length, 6);
  assert.ok(!conversation.requests[6].tools.some((tool) => tool.name === 'search_mail'));
  assert.ok(conversation.requests[6].tools.some((tool) => tool.name === 'move_threads'));
  assert.match(conversation.requests[6].instructions, /lookup limit has been reached/);
  const capped = client([...lookups, { output: [read] }]);
  await assert.rejects(capped.ask(), /lookup limit/);
  assert.equal(capped.reads.length, 6);
});

test('an incomplete provider turn cannot surface a partial action proposal', async () => {
  await assert.rejects(
    client([{ status: 'incomplete', output: [draft] }]).ask(),
    /did not finish the reply/
  );
});

test('failed prompts can retry without duplication, and copy uses visible text', async () => {
  let requests = 0;
  let clipboardText;
  let finishRequest;
  const { default: Chat } = load(
    'mail-assistant.tsx',
    {
      react: React,
      'summermail-exports': {
        localized: (text) => text,
        MessageStore: { thread: () => null, threadId: () => null },
        FocusedPerspectiveStore: { current: () => ({ accountIds: [] }) },
      },
      './ai-provider-settings': {
        resolveMailAssistantProviderConfig: async () => ({ apiKey: 'fake', model: 'fixture' }),
        providerConfigurationIsReady: () => true,
      },
      './mail-assistant-privacy': { emptyAliasMap: () => ({}) },
      './mail-assistant-session-store': { saveMailAssistantDraft: () => {} },
      './openai-mail-assistant-client': {
        askMailAssistant: async () => {
          requests += 1;
          if (requests === 1) throw new Error('The AI provider returned no reply.');
          if (requests === 3)
            return new Promise((resolve) => {
              finishRequest = resolve;
            });
          return { text: '**Found it.**', toolCalls: [] };
        },
      },
      '@electron/remote': {
        clipboard: {
          writeText: (text) => {
            clipboardText = text;
          },
        },
      },
    },
    { AppEnv: { config: { get: () => false } } }
  );
  const chat = new Chat({});
  chat.setState = (update, after) => {
    Object.assign(chat.state, typeof update === 'function' ? update(chat.state) : update);
    after?.();
  };
  chat._persist = () => {};
  chat.state.prompt = 'Find mail';
  await Promise.all([chat._ask(), chat._ask('duplicate submit')]);
  assert.equal(requests, 1);
  assert.equal(chat.state.loading, false);
  assert.equal(chat.state.messages[1].error, true);
  chat.state.prompt = 'My next question';
  await chat._ask('Find mail', true);
  assert.equal(chat.state.prompt, 'My next question');
  assert.equal(chat.state.messages.length, 2);
  assert.equal(chat.state.messages[0].content, 'Find mail');
  const reply = chat.state.messages[1];
  assert.equal(reply.content, '**Found it.**');
  chat._copyReply(reply.id, {
    currentTarget: { closest: () => ({ querySelector: () => ({ innerText: 'Found it.' }) }) },
  });
  assert.equal(clipboardText, 'Found it.');
  assert.equal(chat.state.copyFeedback.copied, true);

  const pending = chat._ask();
  await new Promise(setImmediate);
  assert.equal(requests, 3);
  chat._stop();
  finishRequest({ text: 'This arrived after Stop.', toolCalls: [] });
  await pending;
  assert.equal(chat.state.loading, false);
  assert.equal(chat.state.messages.at(-1).content, 'Response stopped.');
  assert.ok(!chat.state.messages.some((message) => message.content === 'This arrived after Stop.'));
});
