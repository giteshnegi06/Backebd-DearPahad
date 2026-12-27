import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { address, adminLogin, app, base, caller, db, guest, newCustomer, password } from "./helpers.js";

const refresh = (cookie: string, origin = "http://localhost:3000") =>
  request(app).post(`${base}/auth/refresh`).set("Cookie", cookie).set("Origin", origin);
const cookieOf = (answer: { headers: Record<string, unknown> }) =>
  (answer.headers["set-cookie"] as string[] | undefined)?.[0]?.split(";")[0];

describe("sign-up", () => {
  const person = { name: "Meera", email: "Meera@Test.example", phone: "098765-43210", password };

  it("creates the account only after the code", async () => {
    const start = await guest.post("/auth/signup", person);
    expect(start.status).toBe(201);
    expect(start.body.data.otpLength).toBe(4);
    expect(await db.one("SELECT 1 FROM users WHERE email = 'meera@test.example'")).toBeUndefined();
    const { verificationId } = start.body.data;
    const wrong = await guest.post("/auth/verify-email", { verificationId, otp: "9999" });
    expect([wrong.status, wrong.body.error.code]).toEqual([400, "WRONG_CODE"]);
    const right = await guest.post("/auth/verify-email", { verificationId, otp: "1234" });
    expect(right.status).toBe(201);
    expect(right.body.data.user).toMatchObject({ email: "meera@test.example", phone: "9876543210", role: "customer" });
    expect(right.headers["set-cookie"]![0]).toMatch(/HttpOnly.*SameSite=Lax/);
    const again = await guest.post("/auth/verify-email", { verificationId, otp: "1234" });
    expect(again.body.error.code).toBe("CODE_EXPIRED");
    expect((await guest.post("/auth/signup", person)).body.error.code).toBe("EMAIL_IN_USE");
  });

  it("stops guessing after five tries, also in parallel", async () => {
    const { verificationId } = (await guest.post("/auth/signup", { ...person, email: "guess@test.example" })).body.data;
    const tries = await Promise.all(
      Array.from({ length: 12 }, () => guest.post("/auth/verify-email", { verificationId, otp: "0000" })),
    );
    expect(tries.filter(({ body }) => body.error.code === "WRONG_CODE")).toHaveLength(5);
    const right = await guest.post("/auth/verify-email", { verificationId, otp: "1234" });
    expect(right.body.error.code).toBe("CODE_EXPIRED");
  });

  it("does not accept bad input", async () => {
    for (const bad of [{ password: "short1" }, { password: "onlyletters" }, { email: "nope" }, { phone: "12345" }, { name: "" }])
      expect((await guest.post("/auth/signup", { ...person, email: "x@test.example", ...bad })).status).toBe(400);
  });

  it("resends a code only after a pause", async () => {
    const { verificationId } = (await guest.post("/auth/signup", { ...person, email: "again@test.example" })).body.data;
    expect((await guest.post("/auth/resend-otp", { verificationId })).status).toBe(429);
    await db.rows("UPDATE verifications SET sent_at = now() - interval '1 minute' WHERE id = $1", [verificationId]);
    expect((await guest.post("/auth/resend-otp", { verificationId })).status).toBe(200);
  });
});

describe("sessions", () => {
  it("gives a 1 day access token and a 7 day refresh cookie", async () => {
    const customer = await newCustomer();
    const answer = await guest.post("/auth/login", { login: customer.email, password });
    const claims = jwt.decode(answer.body.data.accessToken) as jwt.JwtPayload;
    expect(claims.exp! - claims.iat!).toBe(86_400);
    expect(answer.headers["set-cookie"]![0]).toContain(`Max-Age=${7 * 86_400}`);
    expect(JSON.stringify(answer.body)).not.toMatch(/hash|refresh/i);
  });

  it("answers the same for a wrong password and an unknown email", async () => {
    const customer = await newCustomer();
    const wrong = await guest.post("/auth/login", { login: customer.email, password: "wrong-password-1" });
    const unknown = await guest.post("/auth/login", { login: "nobody@test.example", password });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it("rotates the refresh token and ends the session when an old one is used", async () => {
    const customer = await newCustomer();
    const first = await refresh(customer.cookie);
    expect(first.status).toBe(200);
    const next = cookieOf(first)!;
    expect(next).not.toBe(customer.cookie);
    // A second tab with the old token shortly after: works, without a new cookie.
    const tab = await refresh(customer.cookie);
    expect(tab.status).toBe(200);
    expect(cookieOf(tab)).toBeUndefined();
    // Much later the same old token is a theft.
    await db.rows("UPDATE sessions SET rotated_at = now() - interval '5 minutes' WHERE user_id = $1", [customer.id]);
    expect((await refresh(customer.cookie)).status).toBe(401);
    expect((await refresh(next)).status).toBe(401);
    expect((await caller(first.body.data.accessToken).get("/auth/me")).body.error.code).toBe("SESSION_ENDED");
  });

  it("survives many refreshes at the same moment", async () => {
    const customer = await newCustomer();
    const answers = await Promise.all(Array.from({ length: 8 }, () => refresh(customer.cookie)));
    expect(answers.every(({ status }) => status === 200)).toBe(true);
    expect(answers.filter((answer) => cookieOf(answer))).toHaveLength(1);
  });

  it("does not refresh for other websites, without cookie or after signing out", async () => {
    const customer = await newCustomer();
    expect((await refresh(customer.cookie, "https://evil.example")).status).toBe(403);
    expect((await refresh("dp_refresh=nonsense")).status).toBe(401);
    expect((await refresh("dp_refresh=00000000-0000-0000-0000-000000000000.x")).status).toBe(401);
    await request(app).post(`${base}/auth/logout`).set("Cookie", customer.cookie);
    expect((await refresh(customer.cookie)).status).toBe(401);
    expect((await customer.get("/auth/me")).status).toBe(401);
  });

  it("rejects tokens that are forged, expired or of the wrong kind", async () => {
    const customer = await newCustomer();
    const claims = jwt.decode(customer.token!) as jwt.JwtPayload;
    const sign = (secret: string, more: object) => jwt.sign({ ...claims, ...more }, secret);
    const secret = process.env.JWT_SECRET!;
    expect((await caller(sign("another-secret", {})).get("/auth/me")).status).toBe(401);
    expect((await caller(sign(secret, { exp: 1000 })).get("/auth/me")).body.error.code).toBe("TOKEN_EXPIRED");
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${customer.token!.split(".")[1]}.`;
    expect((await caller(none).get("/auth/me")).status).toBe(401);
    expect((await customer.get("/admin/orders")).status).toBe(401);
    // Even with the right audience the account itself has no access.
    expect((await caller(sign(secret, { aud: "admin" })).get("/admin/orders")).status).toBe(401);
  });

  it("changes the password and signs out other devices", async () => {
    const customer = await newCustomer();
    const other = await guest.post("/auth/login", { login: customer.email, password });
    const body = { currentPassword: password, newPassword: "new-password-9" };
    expect((await customer.post("/auth/change-password", { ...body, currentPassword: "wrong" })).status).toBe(400);
    expect((await customer.post("/auth/change-password", body)).status).toBe(200);
    expect((await customer.get("/auth/me")).status).toBe(200);
    expect((await caller(other.body.data.accessToken).get("/auth/me")).status).toBe(401);
    expect((await guest.post("/auth/login", { login: customer.email, password })).status).toBe(401);
  });

  it("resets a forgotten password without telling who has an account", async () => {
    const customer = await newCustomer();
    const known = await guest.post("/auth/forgot-password", { email: customer.email });
    const unknown = await guest.post("/auth/forgot-password", { email: "nobody@test.example" });
    expect(Object.keys(known.body.data)).toEqual(Object.keys(unknown.body.data));
    const reset = (id: string) => guest.post("/auth/reset-password", { verificationId: id, otp: "1234", newPassword: "fresh-start-7" });
    expect((await reset(unknown.body.data.verificationId)).status).toBe(400);
    expect((await reset(known.body.data.verificationId)).status).toBe(200);
    expect((await customer.get("/auth/me")).status).toBe(401);
    expect((await guest.post("/auth/login", { login: customer.email, password: "fresh-start-7" })).status).toBe(200);
  });

  it("never resets a staff password by email code", async () => {
    const { verificationId } = (await guest.post("/auth/forgot-password", { email: "admin@test.example" })).body.data;
    const answer = await guest.post("/auth/reset-password", { verificationId, otp: "1234", newPassword: "hacked-123" });
    expect(answer.status).toBe(400);
    await adminLogin();
  });

  it("limits wrong passwords per account", async () => {
    const limited = { "x-test-limits": "1" };
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await guest.post("/auth/login", { login: "limit@test.example", password: "wrong-1" }, limited)).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});

describe("admin access", () => {
  it("keeps customers out and separates staff from admins", async () => {
    const customer = await newCustomer();
    expect((await guest.post("/admin/auth/login", { login: customer.email, password })).status).toBe(401);
    const admin = await adminLogin();
    const added = await admin.post("/admin/staff", { name: "Ravi", email: "ravi@test.example", role: "staff" });
    expect(added.status).toBe(201);
    const login = await guest.post("/admin/auth/login", { login: "ravi@test.example", password: added.body.data.password });
    const staff = caller(login.body.data.accessToken);
    expect((await staff.get("/admin/orders")).status).toBe(200);
    for (const path of ["/admin/staff", "/admin/audit-log"]) expect((await staff.get(path)).status).toBe(403);
    expect((await staff.patch("/admin/settings", { shippingFee: 1 })).status).toBe(403);
    // Blocking works at once, although the token is still valid.
    const { id } = added.body.data.staff.find((person: { email: string }) => person.email === "ravi@test.example");
    expect((await admin.patch(`/admin/staff/${id}`, { status: "blocked" })).status).toBe(200);
    expect((await staff.get("/admin/orders")).status).toBe(401);
  });

  it("blocks a customer everywhere", async () => {
    const [admin, customer] = [await adminLogin(), await newCustomer()];
    expect((await admin.patch(`/admin/customers/${customer.id}/status`, { status: "blocked" })).status).toBe(200);
    expect((await customer.get("/auth/me")).status).toBe(401);
    expect((await refresh(customer.cookie)).status).toBe(401);
    expect((await guest.post("/auth/login", { login: customer.email, password })).body.error.code).toBe("ACCOUNT_BLOCKED");
  });
});

describe("account", () => {
  it("keeps one default address and other people's out of reach", async () => {
    const [a, b] = [await newCustomer(), await newCustomer()];
    const first = await a.post("/account/addresses", address);
    expect(first.body.data[0]).toMatchObject({ isDefault: true, phone: "9876543210" });
    const { id } = first.body.data[0];
    const second = await a.post("/account/addresses", { ...address, label: "Office", isDefault: true });
    expect(second.body.data.map((item: { label: string; isDefault: boolean }) => [item.label, item.isDefault])).toEqual([
      ["Office", true],
      ["Home", false],
    ]);
    expect((await b.put(`/account/addresses/${id}`, address)).status).toBe(404);
    expect((await b.delete(`/account/addresses/${id}`)).status).toBe(404);
    const left = await a.delete(`/account/addresses/${second.body.data[0].id}`);
    expect(left.body.data).toHaveLength(1);
    expect(left.body.data[0].isDefault).toBe(true);
    await Promise.all(Array.from({ length: 14 }, () => a.post("/account/addresses", { ...address, isDefault: true })));
    const all = (await a.get("/account/addresses")).body.data;
    expect(all).toHaveLength(10);
    expect(all.filter((item: { isDefault: boolean }) => item.isDefault)).toHaveLength(1);
  });
});
