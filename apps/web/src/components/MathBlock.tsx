import React from "react";
import katex from "katex";

export function MathBlock({ tex, display = false }: { tex: string; display?: boolean }) {
  const rendered = React.useMemo<{ ok: true; html: string } | { ok: false; raw: string }>(() => {
    try {
      const html = katex.renderToString(tex, {
        displayMode: display,
        throwOnError: true,
        strict: false,
      });
      return { ok: true, html };
    } catch {
      // Never inject raw untrusted TeX into dangerouslySetInnerHTML on parse error.
      return { ok: false, raw: tex };
    }
  }, [tex, display]);

  if (!("html" in rendered)) {
    return (
      <code className={display ? "math-fallback block" : "math-fallback"} data-testid="katex-fallback">
        {rendered.raw}
      </code>
    );
  }

  return (
    <span
      className={display ? "math-block" : "math-inline"}
      data-testid="katex-formula"
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  );
}
