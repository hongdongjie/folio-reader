import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/mobile.css";
import { App } from "./App";
import { getMobileCoreService } from "./core";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App service={getMobileCoreService()} />
    </StrictMode>,
  );
}
