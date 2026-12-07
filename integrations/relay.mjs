#!/usr/bin/env node
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pullBoard } from './connectors.mjs';
import { obsidianDraftNote } from '../lib/obsidian.ts';
import { readIntegrationFiles } from '../lib/integration-files.ts';
import { assistantPrompt, assistantResult } from '../lib/assistant-handoff.ts';
import { run as runCli } from './cli.mjs';
const [command, input, output] = process.argv.slice(2);
// API-backed commands live in cli.mjs and exit with the agent contract's codes.
const apiCommands = new Set([
  'login',
  'brief',
  'context',
  'stage',
  'log',
  'draft',
  'plan',
  'status',
  'outcome',
  'hunt',
]);
async function read(path) {
  if (!path) throw Error('An input file is required.');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function save(path, data, markdown = false) {
  if (!path) throw Error('An output file is required.');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    markdown ? data : JSON.stringify(data, null, 2) + '\n',
    {
      flag: 'wx',
      mode: 0o600,
    },
  );
  console.log(
    markdown
      ? 'Saved. Follow the selected integration guide, then return the result to Relay for review.'
      : 'Saved. Import the output in Relay for review.',
  );
}
try {
  if (apiCommands.has(command)) {
    process.exitCode = await runCli(process.argv.slice(2));
  } else if (command === 'board-pull') {
    // Usage: board-pull greenhouse northstar out.json
    const [, provider, board, target] = process.argv.slice(2);
    if (!provider || !board || !target)
      throw Error('Usage: board-pull <greenhouse|lever> <board> output.json');
    const rows = await pullBoard({ provider, board });
    await save(target, rows);
    console.log(`${rows.length} postings normalised from ${provider}.`);
  } else if (command === 'obsidian-pull') {
    const paths = process.argv.slice(3, -1);
    if (!input || !output || paths.some((path) => !/\.md$/i.test(path)))
      throw Error('Usage: obsidian-pull note.md [another.md ...] output.json');
    if (paths.length > 200) throw Error('Select at most 200 research notes.');
    const files = await Promise.all(
      paths.map(async (path) => ({
        name: path,
        size: (await stat(path)).size,
        text: () => readFile(path, 'utf8'),
      })),
    );
    await save(process.argv.at(-1), await readIntegrationFiles(files));
  } else if (command === 'obsidian-draft') {
    if (!input || !output)
      throw Error('Usage: obsidian-draft packet.json output.md');
    const packet = await read(input);
    if (packet?.schema !== 'relay.packet.v1')
      throw Error('Choose a Relay job packet.');
    await save(output, obsidianDraftNote(packet.job, packet.draft), true);
  } else if (command === 'chatgpt-prompt') {
    await save(output, assistantPrompt(await read(input)), true);
  } else if (command === 'chatgpt-draft') {
    if (!input || !output || !process.argv[5])
      throw Error('Usage: chatgpt-draft packet.json draft.txt output.json');
    await save(
      process.argv[5],
      assistantResult(await read(input), await readFile(output, 'utf8')),
    );
  } else {
    console.log(
      'Relay integrations\n  login | brief | log | draft | plan | status | outcome   (local API; see integrations/README.md)\n  board-pull <greenhouse|lever> <board> output.json\n  obsidian-pull note.md [another.md ...] output.json\n  obsidian-draft packet.json output.md\n  chatgpt-prompt packet.json output.md\n  chatgpt-draft packet.json draft.txt output.json\nSee integrations/README.md.',
    );
    if (command && command !== '--help') process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
