import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { Text } from "ink";
import { cleanup, render } from "ink-testing-library";

afterEach(cleanup);

it("renders terminal output with the locked React and Ink versions", async () => {
  const view = render(createElement(Text, null, "Burt terminal smoke"));
  await vi.waitFor(() => expect(view.lastFrame()).toBe("Burt terminal smoke"));
  view.unmount();
});
