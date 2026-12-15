import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { enablePush, isNative, startNative } from "../lib/native";

/** Hooks the Android app into the page: back button, notification taps and push sign-up. */
export default function NativeBridge() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const userId = user?.id;

  useEffect(() => {
    if (isNative) startNative(navigate);
  }, [navigate]);

  useEffect(() => {
    if (isNative && userId) enablePush();
  }, [userId]);

  return null;
}
