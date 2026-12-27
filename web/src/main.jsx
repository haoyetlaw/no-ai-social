import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { DialogHost } from "./components/Dialogs";
import { SecondStepHost } from "./components/SecondStep";
import StaleLinks from "./components/StaleLinks";
import NativeBridge from "./components/NativeBridge";
import { WebNotifications } from "./components/Phone";
import { AuthProvider } from "./lib/auth";
import { setUpAccess } from "./lib/a11y";
import { setUpDevice } from "./lib/device";
import { JoinHost } from "./lib/join";
import "@fontsource-variable/inter/opsz.css";
// Kept for Arabic script; Inter has no Arabic letters, so the browser falls back to Plex there.
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-600.css";
import "./styles/index.css";

setUpDevice();
setUpAccess();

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
        <WebNotifications />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
