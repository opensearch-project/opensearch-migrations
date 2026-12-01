import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { App } from "./app/App";
import { DeploymentGate } from "./app/DeploymentGate";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import "./styles.css";


const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: true,
      retry: 2,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <DeploymentGate><App /></DeploymentGate>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
