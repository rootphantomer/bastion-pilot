import { Command } from 'commander';
import { configPaths, loadConfig, resolveHome, type BastionPilotConfig } from './config.js';
import { startDaemon } from './daemon.js';
import { isPortServing } from './hubClient.js';
import { runMcpServer, runMcpHttpServer } from './mcpServer.js';
import { TranscriptRecorder } from './transcripts.js';
import { VERSION } from './version.js';

const program = new Command();
program
  .name('bastion-pilot')
  .description('BastionPilot local bridge — bring AI agents to bastion web terminals')
  .version(VERSION);

program
  .command('daemon')
  .description('Start the BastionPilot daemon (localhost WS hub + approvals + audit log)')
  .option('-p, --port <port>', 'override the listen port', (v) => Number.parseInt(v, 10))
  .action(async (opts: { port?: number }) => {
    const handle = await startDaemon({ port: opts.port });
    const shutdown = () => {
      handle.close().then(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

program
  .command('mcp')
  .description('Run the MCP stdio server (used by Claude Code, Codex and other MCP clients)')
  .action(async () => {
    await runMcpServer();
  });

program
  .command('mcp-http')
  .description(
    'Run the MCP Streamable HTTP server on 127.0.0.1 (for clients that only accept a URL)'
  )
  .option('-p, --port <port>', 'override the listen port', (v) => Number.parseInt(v, 10))
  .action(async (opts: { port?: number }) => {
    await runMcpHttpServer({ port: opts.port });
  });

program
  .command('init')
  .description('Create the config file (first run) and print setup instructions')
  .action(() => {
    const home = resolveHome();
    const { config, configPath, created } = loadConfig(home);
    printInitSummary(config, configPath, created);
  });

program
  .command('doctor')
  .description('Check daemon and extension connectivity')
  .action(async () => {
    const { config, configPath } = loadConfig(resolveHome());
    const ok = await runDoctor(config, configPath);
    process.exitCode = ok ? 0 : 1;
  });

program
  .command('transcripts')
  .description('List recorded terminal transcripts, or show one by session id')
  .argument('[sessionId]', 'show the transcript of this session instead of listing all')
  .option('--tail <lines>', 'only print the last N lines', (v) => Number.parseInt(v, 10))
  .action((sessionId: string | undefined, opts: { tail?: number }) => {
    const paths = configPaths(resolveHome());
    const recorder = new TranscriptRecorder(paths.transcriptsDir);
    if (!sessionId) {
      const list = recorder.list();
      if (list.length === 0) {
        console.log('No transcripts recorded yet (enable via config: transcripts.enabled).');
        return;
      }
      console.log(`${list.length} transcript(s) in ${paths.transcriptsDir}:\n`);
      for (const item of list) {
        console.log(
          `  ${item.sessionId.padEnd(28)} ${String(item.bytes).padStart(12)} bytes  ${item.modified}`
        );
      }
      return;
    }
    const content = recorder.read(sessionId, opts.tail);
    if (content === null) {
      console.error(`no transcript for session ${sessionId}`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(content);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});

/* ------------------------------------------------------------------ */

function printInitSummary(config: BastionPilotConfig, configPath: string, created: boolean) {
  const paths = configPaths(resolveHome());
  const url = `ws://127.0.0.1:${config.server.port}`;
  console.log(
    `
BastionPilot v${VERSION}
Config:  ${configPath} ${created ? '(created; contains a fresh pairing token)' : '(existing)'}
Daemon:  ${url}
Audit:   ${paths.auditDir}
Outputs: ${paths.outputsDir}
Transcripts: ${paths.transcriptsDir}
Downloads:   ${paths.downloadsDir}

Pairing token (paste into the extension options page):
  ${config.security.token}

1) Install the extension
   Chrome/Edge → chrome://extensions → enable "Developer mode" → "Load unpacked"
   → select packages/extension/dist (or the downloaded release zip, unzipped).

2) Connect the extension and choose the mode
   Open the BastionPilot side panel → Settings → paste the token → Save.
   Grant the extension access to your bastion host origin when prompted.
   Under "Agent 工作模式", pick 审批模式 (default; agent runs commands with approval)
   or 手工模式 (agent suggests commands; you type them by hand).

3) Use it from an MCP client
   Claude Code:  claude mcp add bastion-pilot -- npx -y bastion-pilot mcp
                 (or: claude mcp add bastion-pilot -- <path-to>/dist/cli.js mcp)
   Codex CLI:    add to ~/.codex/config.toml:
                 [mcp_servers.bastion-pilot]
                 command = "bastion-pilot"
                 args = ["mcp"]
   The MCP server reads the current mode on connect and writes it into its instructions
   (tools also follow that mode; call get_config to re-check the live mode).

4) Verify:  bastion-pilot doctor
`
  );
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

async function runDoctor(config: BastionPilotConfig, configPath: string): Promise<boolean> {
  const checks: DoctorCheck[] = [];

  checks.push({
    name: 'config',
    ok: true,
    detail: configPath,
  });

  const serving = await isPortServing(`ws://127.0.0.1:${config.server.port}`);
  let health: Record<string, unknown> | null = null;
  if (serving) {
    try {
      const res = await fetch(`http://127.0.0.1:${config.server.port}/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      health = (await res.json()) as Record<string, unknown>;
    } catch (err) {
      checks.push({
        name: 'daemon',
        ok: false,
        detail: `port is open but /health failed: ${(err as Error).message}`,
      });
    }
  }
  if (health) {
    checks.push({
      name: 'daemon',
      ok: true,
      detail: `v${health.version}, uptime ${health.uptimeS}s, approval mode: ${health.approvalMode}, agent mode: ${health.agentMode ?? 'approval'}`,
    });
    checks.push({
      name: 'extension',
      ok: health.extensionConnected === true,
      detail:
        health.extensionConnected === true
          ? `connected (${health.sessionCount} session(s) hooked)`
          : 'not connected — open the browser side panel and check the daemon URL/token',
    });
  } else if (!serving) {
    checks.push({
      name: 'daemon',
      ok: false,
      detail: 'not running — start it with `bastion-pilot daemon` (or let the MCP server spawn it)',
    });
  }

  let allOk = true;
  console.log(`BastionPilot doctor (v${VERSION})\n`);
  for (const check of checks) {
    if (!check.ok) allOk = false;
    console.log(`  ${check.ok ? '✔' : '✘'} ${check.name.padEnd(24)} ${check.detail}`);
  }
  console.log('');
  return allOk;
}
