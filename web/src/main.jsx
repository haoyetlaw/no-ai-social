import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { DialogHost } from "./components/Dialogs";
import NativeBridge from "./components/NativeBridge";
import { AuthProvider } from "./lib/auth";
import { JoinHost } from "./lib/join";
import "@fontsource/ibm-plex-sans-arabic/400.css";
import "@fontsource/ibm-plex-sans-arabic/500.css";
import "@fontsource/ibm-plex-sans-arabic/600.css";
import "@fontsource/ibm-plex-sans-arabic/700.css";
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

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
        <DialogHost />
        <JoinHost />
        <NativeBridge />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
