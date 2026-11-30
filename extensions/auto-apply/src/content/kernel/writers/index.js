import { getActiveSiteAdapter } from "../adapters.js";
import { antdWriter } from "./antd.js";
import { arcoWriter } from "./arco.js";
import { elementWriter } from "./element.js";
import { nativeWriter } from "./native.js";
import { tdesignWriter } from "./tdesign.js";
import { udWriter } from "./ud.js";

// Writer registry. Every writer implements the frozen contract:
//   detect(element)                       -> { host, kind } | null
//   write(element, value, field, candidate, detected) -> Promise<{ok, reason?, warning?}>
//   readback(element, detected)           -> string (displayed value)
//   validate(element)                     -> {ok, reason?}
//   closeOverlay()                        -> void
// `nativeWriter` is the terminal fallback and always claims the element.

export const FRAMEWORK_WRITERS = [antdWriter, elementWriter, arcoWriter, tdesignWriter, udWriter];
export const WRITERS = [...FRAMEWORK_WRITERS, nativeWriter];
export { antdWriter, elementWriter, arcoWriter, tdesignWriter, udWriter, nativeWriter };

export function getWriterById(id) {
  return WRITERS.find((writer) => writer.id === id) || null;
}

// Adapter `writerHints` (e.g. ["element","antd"] for 北森) reorder detection so
// the site's known families are probed before the rest.
export function getOrderedFrameworkWriters() {
  const hints = getActiveSiteAdapter()?.writerHints;
  if (!Array.isArray(hints) || !hints.length) {
    return FRAMEWORK_WRITERS;
  }
  const hinted = hints.map((id) => FRAMEWORK_WRITERS.find((writer) => writer.id === id)).filter(Boolean);
  const rest = FRAMEWORK_WRITERS.filter((writer) => !hinted.includes(writer));
  return [...hinted, ...rest];
}

// Returns { writer, host, kind } for the first framework writer claiming the
// element, or null when the element is a plain native control.
export function detectFrameworkWriter(element) {
  for (const writer of getOrderedFrameworkWriters()) {
    const detected = writer.detect?.(element);
    if (detected) {
      return { writer, ...detected };
    }
  }
  return null;
}
