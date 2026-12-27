import { describe, expect, it } from "vitest";
import { adminLogin, caller, db, guest, line, newCustomer, orderOf } from "./helpers.js";

const start = async (contact: object) => {
  const answer = await guest.post("/auth/code", contact);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body.data.verificationId as string;
};
const signIn = async (contact: object) => {
  const answer = await guest.post("/auth/code/verify", { verificationId: await start(contact), otp: "1234" });
  return Object.assign(caller(answer.body.data?.accessToken), { answer, user: answer.body.data?.user });
};

describe("signing in with a code", () => {
  it("creates an account for a new mobile number and finds it again", async () => {
    const first = await signIn({ phone: "+91 98111 22333" });
    expect(first.user).toMatchObject({ name: "", phone: "9811122333", phoneVerified: true, email: null, role: "customer" });
    expect(first.answer.headers["set-cookie"]![0]).toMatch(/dp_refresh=.*HttpOnly/);
    expect((await first.patch("/account", { name: "Kiran" })).body.data.name).toBe("Kiran");
    const again = await signIn({ phone: "09811122333" });
    expect(again.user).toMatchObject({ id: first.user.id, name: "Kiran" });
  });

  it("works with an email address, also for an account with a password", async () => {
    const known = await newCustomer();
    expect((await signIn({ email: known.email.toUpperCase() })).user.id).toBe(known.id);
    expect((await signIn({ email: "fresh@test.example" })).user).toMatchObject({ email: "fresh@test.example", phone: null });
  });

  it("makes one account when two tabs confirm at once", async () => {
    const people = await Promise.all(Array.from({ length: 6 }, () => signIn({ phone: "9811100000" })));
    expect(new Set(people.map(({ user }) => user.id)).size).toBe(1);
  });

  it("needs exactly one valid contact and the right code", async () => {
    for (const bad of [{}, { phone: "12345" }, { email: "nope" }, { phone: "9811122333", email: "a@test.example" }])
      expect((await guest.post("/auth/code", bad)).status).toBe(400);
    const verificationId = await start({ phone: "9811155555" });
    expect((await guest.post("/auth/code/verify", { verificationId, otp: "4321" })).body.error.code).toBe("WRONG_CODE");
    // A sign-in code is of no use anywhere else.
    expect((await guest.post("/auth/verify-email", { verificationId, otp: "1234" })).body.error.code).toBe("CODE_EXPIRED");
    expect(await db.one("SELECT 1 FROM users WHERE phone = '9811155555'")).toBeUndefined();
  });

  it("never opens a staff or blocked account", async () => {
    expect((await signIn({ email: "admin@test.example" })).answer.body.error.code).toBe("STAFF_ACCOUNT");
    const [admin, person] = [await adminLogin(), await signIn({ phone: "9811166666" })];
    await admin.patch(`/admin/customers/${person.user.id}/status`, { status: "blocked" });
    expect((await signIn({ phone: "9811166666" })).answer.body.error.code).toBe("ACCOUNT_BLOCKED");
  });

  it("does not trust a mobile number that was only typed in", async () => {
    const answer = await guest.post("/auth/signup", { name: "Old", email: "old@test.example", phone: "9811177777", password: "mountain42air" });
    await guest.post("/auth/verify-email", { verificationId: answer.body.data.verificationId, otp: "1234" });
    expect((await signIn({ phone: "9811177777" })).user.email).toBeNull();
  });

  it("limits codes for one number, however it is written", async () => {
    const statuses: number[] = [];
    for (const phone of ["9811188888", "+91 98111 88888", "098111-88888", "9811188888", "9811188888", "9811188888", "9811188888"])
      statuses.push((await guest.post("/auth/code", { phone }, { "x-test-limits": "1" })).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 201, 429]);
  });
});

describe("email address and mobile number", () => {
  it("change only with a code", async () => {
    const person = await signIn({ phone: "9822200001" });
    const sent = await person.post("/account/contact", { email: "Person@test.example" });
    const { verificationId } = sent.body.data;
    expect((await person.get("/auth/me")).body.data.email).toBeNull();
    // Someone else cannot use the code for their account.
    const stranger = await signIn({ phone: "9822200002" });
    expect((await stranger.post("/account/contact/verify", { verificationId, otp: "1234" })).status).toBe(400);
    const again = (await person.post("/account/contact", { email: "person@test.example" })).body.data.verificationId;
    const saved = await person.post("/account/contact/verify", { verificationId: again, otp: "1234" });
    expect(saved.body.data).toMatchObject({ email: "person@test.example", phone: "9822200001" });
    expect((await signIn({ email: "person@test.example" })).user.id).toBe(person.user.id);
    // The old number no longer opens the account after a change.
    const moved = (await person.post("/account/contact", { phone: "9822200003" })).body.data.verificationId;
    await person.post("/account/contact/verify", { verificationId: moved, otp: "1234" });
    expect((await signIn({ phone: "9822200001" })).user.id).not.toBe(person.user.id);
  });

  it("cannot be taken from another account", async () => {
    const [a, b] = [await signIn({ phone: "9822200004" }), await signIn({ phone: "9822200005" })];
    const { verificationId } = (await b.post("/account/contact", { phone: a.user.phone })).body.data;
    expect((await b.post("/account/contact/verify", { verificationId, otp: "1234" })).body.error.code).toBe("CONTACT_IN_USE");
  });

  it("orders work without an email address and show it once it is there", async () => {
    const person = await signIn({ phone: "9822200006" });
    const order = await person.post("/orders", orderOf([line("walnuts", "250g")]));
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.data.email).toBeNull();
    expect(await db.one("SELECT 1 FROM email_outbox WHERE to_email = ''")).toBeUndefined();
    const admin = await adminLogin();
    expect((await admin.get(`/admin/orders?q=${order.body.data.number}`)).body.data).toHaveLength(1);
    expect((await admin.get("/admin/customers?q=9822200006")).body.data).toHaveLength(1);
    const { verificationId } = (await person.post("/account/contact", { email: "six@test.example" })).body.data;
    await person.post("/account/contact/verify", { verificationId, otp: "1234" });
    expect((await person.post("/orders", orderOf([line("walnuts", "250g")]))).body.data.email).toBe("six@test.example");
  });
});

describe("own account of staff", () => {
  const me = { name: "Rohit", username: "Rohit.Admin", email: "admin@test.example", currentPassword: "admin-password-1" };

  it("changes name and username, and both ways of signing in work", async () => {
    const admin = await adminLogin();
    expect((await admin.put("/admin/auth/me", { ...me, currentPassword: "wrong" })).body.error.code).toBe("WRONG_PASSWORD");
    expect((await admin.put("/admin/auth/me", { ...me, username: "a b" })).status).toBe(400);
    const saved = await admin.put("/admin/auth/me", me);
    expect(saved.body.data).toMatchObject({ name: "Rohit", username: "rohit.admin" });
    for (const login of ["rohit.admin", "ROHIT.ADMIN", "admin@test.example"])
      expect((await guest.post("/admin/auth/login", { login, password: me.currentPassword })).status).toBe(200);
    const added = await admin.post("/admin/staff", { name: "Ravi", email: "ravi2@test.example", role: "staff" });
    const { password } = added.body.data;
    const staff = caller((await guest.post("/admin/auth/login", { login: "ravi2@test.example", password })).body.data.accessToken);
    const taken = { name: "Ravi", username: "rohit.admin", email: "ravi2@test.example", currentPassword: password };
    expect((await staff.put("/admin/auth/me", taken)).body.error.code).toBe("USERNAME_IN_USE");
    expect((await staff.put("/admin/auth/me", { ...taken, username: null, email: "admin@test.example" })).body.error.code).toBe("EMAIL_IN_USE");
  });

  it("changes the admin password", async () => {
    const admin = await adminLogin();
    const body = { currentPassword: "admin-password-1", newPassword: "another-pass-2" };
    expect((await admin.post("/admin/auth/change-password", body)).status).toBe(200);
    expect((await guest.post("/admin/auth/login", { login: "admin@test.example", password: "admin-password-1" })).status).toBe(401);
    expect((await guest.post("/admin/auth/login", { login: "admin@test.example", password: "another-pass-2" })).status).toBe(200);
  });
});
