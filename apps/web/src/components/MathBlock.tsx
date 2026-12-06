import React from "react";
import katex from "katex";

export function MathBlock({ tex, display = false }: { tex: string; display?: boolean }) {
  const html = React.useMemo(() => {
    try {
      return katex.renderToString(tex, {
        displayMode: display,
        throwOnError: false,
        strict: false,
      });
    } catch {
      return tex;
    }
  }, [tex, display]);

  return (
    <span
      className={display ? "math-block" : "math-inline"}
      data-testid="katex-formula"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
