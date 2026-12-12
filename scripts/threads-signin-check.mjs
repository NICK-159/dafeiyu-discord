import assert from "node:assert/strict";
import { chromium } from "playwright";
import { signInOnce } from "./threads-signin.mjs";

const browser = await chromium.launch({ channel: "chromium" });
try {
  const page = await browser.newPage();
  const credentials = { username: "fixture", password: "sample" };
  for (const [url, extra, expected] of [
    ["https://www.threads.com/login", "", true],
    ["https://www.threads.com/login", '<input autocomplete="one-time-code">', false],
    ["https://example.org/login", "", false],
    ["https://www.threads.com/", "", false],
  ]) {
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<form method="post" onsubmit="window.calls++;return false">
        <input name="username"><input type="password">${extra}<button>Log in</button>
        </form><script>window.calls=0</script>`,
    }));
    await page.goto(url);
    assert.equal(await signInOnce(page, credentials), expected);
    assert.equal(await signInOnce(page, credentials), false);
    assert.equal(await page.evaluate(() => window.calls), Number(expected));
    if (!expected) assert.equal(await page.locator("input[type=password]").inputValue(), "");
    await page.unrouteAll();
  }
  console.log("離線登入表單測試通過");
} finally {
  await browser.close();
}
