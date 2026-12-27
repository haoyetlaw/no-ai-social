import { lazyWindow } from "../lib/lazyPage";

/** The Create window with its photo and video editors, loaded when it's first needed. */
export default lazyWindow(() => import("./CreatePost"));
