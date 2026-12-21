import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StageApp } from "./StageApp.tsx";
import "./stage.css";

const container = document.getElementById("stage-root");
if (!container) throw new Error("Missing #stage-root element");

createRoot(container).render(
  <StrictMode>
    <StageApp />
  </StrictMode>,
);
