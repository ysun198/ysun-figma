const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StdioClientTransport,
} = require('@modelcontextprotocol/sdk/client/stdio.js');

// Each session has a separate transport/process. Only the temporary companion
// and its native editors are shared, just as they are across conversations.
async function sessions(t, directory, count) {
  const clients = Array.from(
    { length: count },
    (_, i) => new Client({ name: 'session-' + i, version: '1' }),
  );
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
  });
  return Promise.all(
    clients.map(async (client) => {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [path.join(__dirname, '../../build/plugin/src/host/mcp.cjs')],
          env: { FIGMA_PLUGIN_STATE_DIR: directory },
        }),
      );
      return async (name, input) => {
        const result = await client.callTool({ name, arguments: input });
        if (result.isError)
          throw Object.assign(
            new Error(result.structuredContent.error),
            result.structuredContent,
          );
        return result.structuredContent;
      };
    }),
  );
}
module.exports = { sessions };
