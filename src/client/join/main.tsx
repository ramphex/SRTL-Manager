import React from "react";
import { createRoot } from "react-dom/client";
import { JoinPage } from "./joinPage";
import "./join.css";

createRoot(document.getElementById("join-root")!).render(
  <React.StrictMode>
    <JoinPage />
  </React.StrictMode>
);
