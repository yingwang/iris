/**
 * Hide and collect <remember> blocks without assuming Claude's stream
 * deltas line up with tag boundaries.
 */
export function createRememberStream() {
  let inside = false;
  let fact = "";

  return {
    push(chunk) {
      let pending = String(chunk || "");
      let text = "";
      const facts = [];

      while (pending) {
        if (inside) {
          const closeAt = pending.toLowerCase().indexOf("</remember>");
          if (closeAt === -1) {
            fact += pending;
            break;
          }
          fact += pending.slice(0, closeAt);
          const clean = fact.trim();
          if (clean) facts.push(clean);
          fact = "";
          inside = false;
          pending = pending.slice(closeAt + "</remember>".length);
          continue;
        }

        const openAt = pending.toLowerCase().indexOf("<remember>");
        if (openAt === -1) {
          text += pending;
          break;
        }
        text += pending.slice(0, openAt);
        inside = true;
        pending = pending.slice(openAt + "<remember>".length);
      }

      return { text, facts };
    },

    flush() {
      // An incomplete memory block is private metadata, not display text.
      inside = false;
      fact = "";
    },
  };
}
