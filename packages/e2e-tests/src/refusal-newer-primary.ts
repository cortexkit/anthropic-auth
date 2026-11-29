import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export function newerPrimaryControl(directory: string) {
  const command = join(directory, 'newer-primary-command.json')
  const result = join(directory, 'newer-primary-result.json')
  return {
    // The mock holds the response open while the child invokes the real
    // provider callback. A command can require text from the host-facing stream.
    source: `
import { existsSync, readFileSync, unlinkSync, renameSync, writeFileSync } from 'node:fs';
const raceCommand = ${JSON.stringify(command)};
const raceResult = ${JSON.stringify(result)};
let sendNewer;
const receivedText = new Set();
const observeResponseText = (response) => {
  if (!response?.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const decoder = new TextDecoder();
  let pending = '';
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') receivedText.add(event.delta.text);
      }
      controller.enqueue(chunk);
    },
  })), response);
};
const editHistory = (history, edit) => edit
  ? JSON.parse(JSON.stringify(history), (_key, value) => typeof value === 'string' ? value.replace(edit.from, edit.to) : value)
  : history;
setInterval(async () => {
  if (!sendNewer || !existsSync(raceCommand)) return;
  const { text, edit, afterText } = JSON.parse(readFileSync(raceCommand, 'utf8'));
  if (afterText !== undefined && !receivedText.delete(afterText)) return;
  unlinkSync(raceCommand);
  let result;
  try { result = { value: await sendNewer(text, edit) }; }
  catch (error) { result = { error: String(error) }; }
  writeFileSync(raceResult + '.new', JSON.stringify(result));
  renameSync(raceResult + '.new', raceResult);
}, 20).unref();
`,
    async send(
      text: string,
      edit?: { from: string; to: string },
      afterText?: string,
    ) {
      await writeFile(
        `${command}.new`,
        JSON.stringify({ text, edit, afterText }),
      )
      await rename(`${command}.new`, command)
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const data = await readFile(result, 'utf8').catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
            return undefined
          },
        )
        if (data != null) {
          const { value, error } = JSON.parse(data)
          if (error) throw new Error(`Newer primary failed: ${error}`)
          return value as unknown
        }
        await Bun.sleep(25)
      }
      throw new Error(
        `Newer primary callback did not complete${afterText === undefined ? '' : ` after observing ${JSON.stringify(afterText)}`}`,
      )
    },
  }
}
