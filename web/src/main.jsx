import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { DialogHost } from "./components/Dialogs";
import { SecondStepHost } from "./components/SecondStep";
import StaleLinks from "./components/StaleLinks";
import NativeBridge from "./components/NativeBridge";
import { AuthProvider } from "./lib/auth";
import { JoinHost } from "./lib/join";
import "@fontsource-variable/inter/opsz.css";
// Kept for Arabic script; Inter has no Arabic letters, so the browser falls back to Plex there.
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-600.css";
import "./styles.css";
import "./theme.css";
import "./mono.css";
import "./human.css";
import "./polish.css";
import "./formats.css";
import "./chat.css";
import "./explore.css";
import "./account.css";
import "./editor.css";
import "./palette.css";
import "./guest.css";
import "./actions.css";
import "./design.css";
import "./support.css";
import "./settings.css";
import "./backup.css";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
        <DialogHost />
        <JoinHost />
        <SecondStepHost />
        <StaleLinks />
        <NativeBridge />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
