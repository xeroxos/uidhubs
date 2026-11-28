import { useState, type FormEvent } from "react";

type Event = { action: string; timestamp: string; entries: string[] };

export default function AdminPage() {
  const [key, setKey] = useState("");
  const [events, setEvents] = useState<Event[]>([]);
  const [status, setStatus] = useState("");

  async function loadEvents(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("Loading…");
    try {
      const response = await fetch("/api/admin/events", {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!response.ok) throw new Error("Unable to load events");
      const data: { events: Event[] } = await response.json();
      setEvents(data.events);
      setStatus(data.events.length ? "" : "No events");
    } catch {
      setEvents([]);
      setStatus("Unable to load events");
    }
  }

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">UID activity</h1>
      <form onSubmit={loadEvents} className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1">
          Admin key
          <input required type="password" value={key} onChange={e => setKey(e.target.value)} />
        </label>
        <button type="submit" className="rounded border px-3 py-1">Load events</button>
      </form>
      <p role="status">{status}</p>
      <ul className="space-y-2">
        {events.map((item, index) => (
          <li key={`${item.timestamp}-${index}`} className="rounded border p-2">
            <time dateTime={item.timestamp}>{new Date(item.timestamp).toLocaleString()}</time>
            <div>{item.action}</div>
            <div className="break-all">{item.entries.join(", ")}</div>
          </li>
        ))}
      </ul>
    </main>
  );
}
