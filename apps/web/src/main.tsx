import React from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "@xterm/xterm/css/xterm.css";
import "@xyflow/react/dist/style.css";
import "./styles/tokens.css";
import "./styles/app.css";
import { App } from "./App.tsx";
import { installFocusSource } from "./lib/focusSource.ts";

installFocusSource(window, document.documentElement);

createRoot(document.getElementById("root")!).render(<App />);
