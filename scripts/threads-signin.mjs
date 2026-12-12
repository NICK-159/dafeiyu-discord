import { readFileSync } from "node:fs";
import { parse } from "dotenv";

export function loginSettings(env = process.env) {
  const file = env.THREADS_ENV_FILE || ".env";
  let values = {};
  try {
    values = parse(readFileSync(file));
  } catch (error) {
    if (env.THREADS_ENV_FILE || error.code !== "ENOENT") throw error;
  }
  const get = key => env[key] ?? values[key];
  if (get("THREADS_AUTO_LOGIN") !== "true") return null;
  const username = get("THREADS_USERNAME")?.trim();
  const password = get("THREADS_PASSWORD");
  return username && password ? { username, password } : null;
}

export async function signInOnce(page, credentials) {
  if (!credentials) return false;
  const allowed = () => {
    const url = new URL(page.url());
    return url.origin === "https://www.threads.com" && /^\/login\/?$/.test(url.pathname);
  };
  if (!allowed()) return false;
  const password = page.locator('input[type="password"]:visible');
  await password.waitFor({ timeout: 6000 });
  const username = page.locator('input:is([name=username],[autocomplete=username],[type=text],[type=email]):visible');
  const submit = page.getByRole("button", { name: /^(登入|登录|Log in|Sign in)$/i });
  // 固定在同一份文件，導頁後不重新定位或再次送出。
  const [user, pass] = await Promise.all([username.elementHandle({ timeout: 2000 }), password.elementHandle({ timeout: 2000 })]);
  const safe = () => allowed() && user.evaluate((input, other) => {
    const form = input.form;
    return input.isConnected && other.isConnected && form === other.form &&
      (!form || (form.method === "post" && new URL(form.action).origin === location.origin)) &&
      !document.querySelector('input[autocomplete="one-time-code"], iframe[src*="captcha"]');
  }, pass);
  if (!await safe() || await user.inputValue() || await pass.inputValue()) return false;
  await user.fill(credentials.username, { timeout: 2000 });
  if (!await safe()) return false;
  await pass.fill(credentials.password, { timeout: 2000 });
  const button = await submit.elementHandle({ timeout: 3000 });
  if (!await safe() || await button.evaluate(el => el.hasAttribute("formaction"))) return false;
  await button.click({ timeout: 4000 });
  return true;
}
