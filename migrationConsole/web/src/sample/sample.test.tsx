import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";

import { getConfigurationDocument } from "../api/client";
import { App } from "../app/App";
import { server } from "../test/server";
import { sampleHandlers } from "./handlers";

// Rendering the whole application and driving the full edit-and-review flow
// regularly needs more than the 5-second default on loaded CI runners.
test("a contributor can correct an invalid source and review the saved change", { timeout: 30_000 }, async () => {
  server.resetHandlers(...sampleHandlers(sessionStorage));
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider>);
  await user.click(await screen.findByRole("button", { name: "Edit configuration" }));
  await user.click(await screen.findByRole("treeitem", { name: /^legacy,/ }));
  const endpoint = await screen.findByRole("textbox", { name: "Endpoint" });
  await user.clear(endpoint);
  await user.type(endpoint, "updated.example");
  expect(await within(screen.getByRole("row", { name: /Endpoint/ })).findByRole("alert"))
    .toHaveTextContent(/https?:\/\//);
  await user.clear(endpoint);
  await user.type(endpoint, "https://updated.example:9200");
  await user.click(screen.getByRole("button", { name: "Save and submit" }));
  const review = await screen.findByRole("dialog", { name: "Submit configuration?" });
  expect(await within(review).findByText(/Endpoint changed from .*legacy.example.com.* to .*updated.example/))
    .toBeVisible();
  expect(within(review).getByRole("button", { name: "Confirm submit" })).toBeDisabled();

  // Reinitialize the fixtures as a tab reload would.
  server.resetHandlers(...sampleHandlers(sessionStorage));
  expect((await getConfigurationDocument()).rawYaml).toContain("https://updated.example:9200");
});
