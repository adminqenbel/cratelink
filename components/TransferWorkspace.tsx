"use client";

import { useState } from "react";
import { ReceiveCodeForm } from "./ReceiveCodeForm";
import { UploadForm } from "./UploadForm";

export function TransferWorkspace() {
  const [view, setView] = useState<"send" | "receive">("send");

  return (
    <>
      <div className="transfer-switch md:hidden" role="group" aria-label="Transfer options">
        <button type="button" aria-pressed={view === "send"} aria-controls="send-panel" onClick={() => setView("send")}>
          Send
        </button>
        <button type="button" aria-pressed={view === "receive"} aria-controls="receive-panel" onClick={() => setView("receive")}>
          Receive
        </button>
      </div>
      <div className="transfer-grid">
        <section id="send-panel" aria-labelledby="send-heading" className={`send-panel ${view === "send" ? "block" : "hidden"} md:block`}>
          <div className="send-panel-header">
            <span className="panel-icon send-icon" aria-hidden="true">↑</span>
            <h2 id="send-heading">Send files</h2>
          </div>
          <UploadForm />
        </section>
        <section id="receive-panel" aria-labelledby="receive-heading" className={`receive-panel ${view === "receive" ? "block" : "hidden"} md:block`}>
          <span className="panel-icon receive-icon" aria-hidden="true">↓</span>
          <h2 id="receive-heading">Receive with a code</h2>
          <p className="receive-intro">Enter the letters and numbers the sender shared with you.</p>
          <ReceiveCodeForm />
        </section>
      </div>
    </>
  );
}
