import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { DialogHost } from "./components/Dialogs";
import { SecondStepHost } from "./components/SecondStep";
import NoConnection from "./components/NoConnection";
import StaleLinks from "./components/StaleLinks";
import NativeBridge from "./components/NativeBridge";
import { WebNotifications } from "./components/Phone";
import { AuthProvider } from "./lib/auth";
import { setUpAccess } from "./lib/a11y";
import { setUpDevice } from "./lib/device";
import { JoinHost } from "./lib/join";
import "@fontsource-variable/inter/opsz.css";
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
        <NoConnection />
        <NativeBridge />
        <WebNotifications />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
