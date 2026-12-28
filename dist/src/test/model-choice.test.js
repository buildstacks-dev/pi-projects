import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinator, register, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const tagOf = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
test("coordinator picks a model and effort with a reason, shows it, and the user can override it", async () => {
    const w = await world((ask) => {
        if (ask.thread !== "coordinator")
            return ask.lastRole === "user" ? call("post_update", { text: "Done" }) : done;
        if (ask.lastRole === "tool")
            return done;
        if (ask.last.includes("build the architecture")) {
            return call("start_task", { title: "Design the architecture", brief: "b", citedMessageIds: [tagOf(ask.last)],
                model: "fake/other", thinkingLevel: "high", modelReason: "Security and architecture work" });
        }
        if (ask.last.includes("without a reason")) {
            return call("start_task", { title: "No reason", brief: "b", citedMessageIds: [tagOf(ask.last)], model: "fake/other" });
        }
        if (ask.last.includes("use script low")) {
            return call("set_thread_model", { threadId: "T01", userMessageId: tagOf(ask.last), model: "fake/script", thinkingLevel: "low" });
        }
        return done;
    });
    register(w);
    const host = await coordinator(w, { env: { PI_PROJECTS_MODEL_ASK_MS: "300" } });
    try {
        await host.send("/project open Test");
        await host.say("build the architecture");
        const thread = (await w.thread("T01")).thread;
        assert.deepEqual([thread.model, thread.thinkingLevel, thread.modelReason], ["fake/other", "high", "Security and architecture work"]);
        const receipt = (await host.entries("pi-projects-receipt")).find((e) => e.data.threadId === "T01").data;
        assert.deepEqual([receipt.model, receipt.thinkingLevel, receipt.modelReason], ["fake/other", "high", "Security and architecture work"]);
        assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /Using fake\/other \(high\) — Security and architecture work\./);
        assert.equal(host.dialogs.length, 0, "no model question is asked when the coordinator is not unsure");
        assert.match(w.asks.find((a) => a.thread === "coordinator").all, /askModel applies only to model or effort choice/);
        await host.say("start it without a reason");
        assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /Give a one-line modelReason/);
        assert.equal((await w.snapshot()).threads.length, 1, "a choice without a reason does not start a thread");
        await w.state("T01", "idle");
        await host.say("what model is T01 using?");
        const stateText = w.asks.filter((a) => a.thread === "coordinator").at(-1).all;
        assert.match(stateText, /Available models: fake\/other, fake\/script/);
        assert.match(stateText, /T01 · Design the architecture · idle · .*fake\/other \(thread\) · high · model reason: Security and architecture work/);
        await host.say("use script low for T01");
        const after = (await w.thread("T01")).thread;
        assert.deepEqual([after.model, after.thinkingLevel, after.modelReason], ["fake/script", "low", null], "the user override wins and clears the old model reason");
        assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /uses fake\/script \(low\)/);
    }
    finally {
        await host.close();
        await w.close();
    }
});
test("an uncertain model choice asks once, proceeds on timeout, and never auto-approves a pending question", async () => {
    const w = await world((ask) => {
        if (ask.thread !== "coordinator") {
            if (ask.thread === "T01" && ask.lastRole === "user")
                return call("request_decision", { question: "Deploy to production?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] });
            return ask.lastRole === "user" ? call("post_update", { text: "Done" }) : done;
        }
        if (ask.lastRole === "tool")
            return done;
        if (ask.last.includes("unsure")) {
            return call("start_task", { title: "Unsure task", brief: "b", citedMessageIds: [tagOf(ask.last)],
                model: "fake/other", thinkingLevel: "high", modelReason: "Not sure whether this needs the stronger model", askModel: true });
        }
        return done;
    });
    register(w);
    let answerModel;
    const host = await coordinator(w, {
        env: { PI_PROJECTS_MODEL_ASK_MS: "400" },
        ignore: (r) => r.method === "select" && /Use fake\/other/.test(r.title) && answerModel === undefined,
        answer: (r) => (r.method === "select" && /Use fake\/other/.test(r.title) ? answerModel : r.method === "confirm" ? true : r.options?.includes("Yes") ? "Yes" : undefined),
    });
    try {
        await host.send("/project open Test");
        const first = await w.start("Ask the user");
        await until("the pending question", async () => (await w.snapshot()).decisions.length === 1);
        assert.equal((await w.thread(first)).thread.state, "waiting_user");
        await host.say("unsure model please");
        const question = host.dialogs.find((d) => /Use fake\/other \(high\)/.test(d.title));
        assert.ok(question, "the coordinator asked about the model");
        assert.match(question.title, /Not sure whether this needs the stronger model/);
        assert.deepEqual(question.options, ["Yes, use fake/other (high)", "No, let me choose"]);
        assert.equal(question.timeout, 400);
        await w.state("T02", "idle");
        const t2 = (await w.thread("T02")).thread;
        assert.deepEqual([t2.model, t2.thinkingLevel, t2.modelReason], ["fake/other", "high", "Not sure whether this needs the stronger model"]);
        await sleep(150);
        const snap = await w.snapshot();
        assert.equal(snap.decisions.length, 1, "the model timeout left the question pending");
        assert.equal(snap.decisions[0].status, "pending");
        assert.equal(snap.decisions[0].outcome, null);
        assert.equal(snap.decisions[0].answer, null);
        assert.equal((await w.thread(first)).thread.state, "waiting_user");
        answerModel = "No, let me choose";
        await host.say("unsure model please again");
        assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).last, /wants to choose the model or effort themselves/);
        assert.equal((await w.snapshot()).threads.length, 2, "an explicit no does not start the thread");
        assert.equal((await w.snapshot()).decisions.length, 1, "the pending question is still open");
    }
    finally {
        await host.close();
        await w.close();
    }
});
