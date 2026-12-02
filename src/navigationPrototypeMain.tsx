import React from "react";
import ReactDOM from "react-dom/client";
import { NavigationPrototype } from "./components/NavigationPrototype/NavigationPrototype";
import "./App.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <NavigationPrototype />
  </React.StrictMode>,
);
