import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import "../styles.css";

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(error => console.error("Service worker registration failed", error));
  });
}

class AppBoundary extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error("Agency Manager failed to render", error, info); }
  render() {
    if (this.state.error) return <div className="auth-wrap"><section className="auth-card"><h1>Agency Manager could not load</h1><p>{this.state.error.message}</p><button className="btn" onClick={() => window.location.reload()}>Reload app</button></section></div>;
    return this.props.children;
  }
}

createRoot(document.getElementById("app")).render(<React.StrictMode><AppBoundary><App /></AppBoundary></React.StrictMode>);
