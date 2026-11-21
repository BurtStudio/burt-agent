// Recorded remote text chunks are data, not proposals or local tool calls.
export function foldA2AMessages(events) {
  const output = [], streams = new Map();
  for (const event of events) {
    if (event.type !== "message" || event.data?.a2a !== true || typeof event.data.streamId !== "string") { output.push(event); continue; }
    const key = `${event.runId}\0${event.agentId}\0${event.data.streamId}`;
    const previous = streams.get(key);
    if (previous) {
      previous.text = event.data.append === true ? previous.text + event.text : event.text;
      previous.at = event.at;
    } else {
      const message = { ...event, data: { ...event.data }, text: event.text };
      streams.set(key, message); output.push(message);
    }
  }
  return output;
}
