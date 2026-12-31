import "@fontsource-variable/geist";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { applyTheme, loadTheme } from "@ui/web-ui.js";
import { App } from "./App";

applyTheme(loadTheme());

createRoot(document.getElementById("root")!).render(<App />);
