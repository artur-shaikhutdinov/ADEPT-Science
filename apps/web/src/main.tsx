import React from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "@xterm/xterm/css/xterm.css";
import "@xyflow/react/dist/style.css";
import "./styles/tokens.css";
import "./styles/app.css";
import { App } from "./App.tsx";

createRoot(document.getElementById("root")!).render(<App />);
