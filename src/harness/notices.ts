import type { RuntimeEvent } from "../runtime.js";
import { notificationBytes } from "../quickjs/protocol.js";

type Notification = Extract<RuntimeEvent, { type: "notification" }>;
type Pressure = Extract<RuntimeEvent, { type: "capacityPressure" }>;

export function makeNotices() {
  const events: Array<Notification> = [];
  let pressure: Pressure | undefined;
  let dropped = 0;
  let bytes = 0;
  function publish(event: RuntimeEvent) {
    if (event.type === "capacityPressure") {
      // A VM may have many pending launches. List each waiting parent once.
      pressure = { ...event, waiting: [...new Set(event.waiting)] };
      return;
    }
    const size = Buffer.byteLength(JSON.stringify(event)) + Number(events.length > 0);
    if (bytes + size <= notificationBytes) {
      events.push(event);
      bytes += size;
    } else {
      dropped++;
    }
  }

  function render(items: Array<Notification>, more = false) {
    return (
      "Execution notices (data from running work): " +
      JSON.stringify({ events: items, pressure, dropped, more: more || undefined })
    );
  }
  function pending() {
    return events.length || pressure || dropped ? render(events) : "";
  }

  // Keep the undelivered suffix, including a single notice larger than the
  // available window. A transient notice belongs to just one inference.
  function take(fits: (text: string) => boolean) {
    let text = pending();
    if (!text) {
      return "";
    }
    if (fits(text)) {
      events.length = 0;
    } else {
      if (!fits(render([], true))) {
        return "";
      }
      let low = 0;
      let high = events.length;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (fits(render(events.slice(0, mid), true))) {
          low = mid;
        } else {
          high = mid;
        }
      }
      const items = events.splice(0, low);
      const event = events[0];
      if (!items.length && event) {
        const chars = Array.from(event.message);
        high = chars.length;
        while (high - low > 1) {
          const mid = Math.floor((low + high) / 2);
          if (fits(render([{ ...event, message: chars.slice(0, mid).join("") }], true))) {
            low = mid;
          } else {
            high = mid;
          }
        }
        if (low) {
          items.push({ ...event, message: chars.slice(0, low).join("") });
          event.message = chars.slice(low).join("");
        }
      }
      if (!items.length && !pressure && !dropped) {
        return "";
      }
      text = render(items, true);
    }
    bytes = Buffer.byteLength(JSON.stringify(events)) - 2;
    pressure = undefined;
    dropped = 0;
    return text;
  }
  return { publish, pending, take };
}
