import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type Page } from "puppeteer";
import { z } from "zod";
import { ShoppingError } from "./shopping/model.js";

const credentialsSchema = z.object({ username: z.string().min(1), password: z.string().min(1) });
const itemSchema = z.object({ fields: z.array(z.object({ purpose: z.string().optional(), value: z.string().optional() })) });
export type Credentials = z.infer<typeof credentialsSchema>;
export type OnePasswordConfig = { executable: string; account: string; vault: string; item: string };

export async function readOnePassword(config: OnePasswordConfig): Promise<Credentials> {
    try {
        const run = promisify(execFile);
        const { stdout: session } = await run(config.executable, ["signin", "--account", config.account], { timeout: 60_000, maxBuffer: 64 * 1024 });
        const env = { ...process.env };
        for (const line of session.split("\n").filter(line => line.trim())) {
            const match = /^export (OP_SESSION_[A-Za-z0-9_]+)="([^"\r\n]+)";?$/.exec(line.trim());
            if (!match) throw new Error("Unexpected 1Password session response");
            env[match[1]] = match[2];
        }
        const { stdout } = await run(config.executable,
            ["item", "get", config.item, "--vault", config.vault, "--account", config.account, "--format=json"],
            { timeout: 60_000, maxBuffer: 1024 * 1024, env });
        const item = itemSchema.parse(JSON.parse(stdout));
        return credentialsSchema.parse({
            username: item.fields.find(field => field.purpose === "USERNAME")?.value,
            password: item.fields.find(field => field.purpose === "PASSWORD")?.value,
        });
    } catch {
        throw new ShoppingError("VAULT_UNAVAILABLE", "Unlock 1Password and authorize its CLI integration. Credentials and CLI errors are never returned.");
    }
}

export class ShufersalAuthentication {
    constructor(private readonly credentials: () => Promise<Credentials>, private readonly base = "https://www.shufersal.co.il") {}

    async ensure(page: Page): Promise<{ authenticated: true; reused: boolean }> {
        const origin = new URL(this.base).origin;
        const link = "a[href='/online/he/my-account']";
        // The account link renders shortly after DOMContentLoaded, so allow it a brief moment after each navigation.
        const signedIn = async (settleMs = 0) => {
            if (new URL(page.url()).origin !== origin) return false;
            if (settleMs) await page.waitForSelector(link, { timeout: settleMs }).catch(() => undefined);
            return Boolean(await page.$(link));
        };
        const settle = 5_000;
        if (await signedIn()) return { authenticated: true, reused: true };
        await page.goto(new URL("/online/he/my-account/personal-area/orders/online-orders", origin).href, { waitUntil: "domcontentloaded" });
        if (await signedIn(settle)) return { authenticated: true, reused: true };
        // The account area can answer with a transient CDN "Server Error" page while the session is still valid.
        // Confirm on the storefront before concluding the session is gone (a signed-in user is never shown the login form).
        await page.goto(new URL("/online/he/A", origin).href, { waitUntil: "domcontentloaded" });
        if (await signedIn(settle)) return { authenticated: true, reused: true };
        await page.goto(new URL("/online/he/login", origin).href, { waitUntil: "domcontentloaded" });
        // A signed-in session is redirected away from the login page; nothing is submitted in that case.
        if (!new URL(page.url()).pathname.endsWith("/login") && await signedIn(settle)) return { authenticated: true, reused: true };
        const email = "input[name='j_username']";
        const password = "input[name='j_password']";
        let secret: Credentials | undefined;
        try {
            await page.waitForSelector(email, { visible: true });
            await page.waitForSelector(password, { visible: true });
            const valid = await page.$eval(password, (input, expectedOrigin) => input instanceof HTMLInputElement
                && input.type === "password" && location.origin === expectedOrigin
                && input.form?.method.toLowerCase() === "post"
                && new URL(input.form.action).origin === expectedOrigin, origin);
            if (!valid) throw new ShoppingError("UNSAFE_LOGIN_FORM", "The login form does not match the expected secure origin.");
            secret = credentialsSchema.parse(await this.credentials());
            if (new URL(page.url()).origin !== origin) throw new ShoppingError("UNSAFE_LOGIN_FORM", "The login page changed before authentication.");
            await page.$eval(email, input => { if (input instanceof HTMLInputElement) input.value = ""; });
            await page.$eval(password, input => { if (input instanceof HTMLInputElement) input.value = ""; });
            await page.type(email, secret.username);
            await page.type(password, secret.password);
            await Promise.all([
                page.waitForNavigation({ waitUntil: "domcontentloaded" }),
                page.click("::-p-aria(כניסה[role=\"button\"])")
            ]);
            if (!await signedIn()) throw new ShoppingError("AUTHENTICATION_REQUIRED", "Sign-in was not confirmed. Check for a verification challenge; no automatic retry was made.");
            return { authenticated: true, reused: false };
        } catch (error) {
            if (error instanceof ShoppingError) throw error;
            throw new ShoppingError("AUTHENTICATION_REQUIRED", "Sign-in could not be verified. No automatic retry was made; check 1Password or a site verification challenge.");
        } finally {
            secret = undefined;
            try {
                await page.$$eval("input[name='j_username'],input[name='j_password']", inputs => inputs.forEach(input => {
                    if (input instanceof HTMLInputElement) input.value = "";
                }));
            } catch { /* Navigation can destroy the form; never expose a browser error. */ }
        }
    }
}
