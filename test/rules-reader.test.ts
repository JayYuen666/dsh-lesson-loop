// 客户端规则读取接口（src/rules-reader.ts）的挂载纪律直测。
//
// 为什么单独立一份：这份读取器是**卡片生命周期内唯一**持有远程通道的地方，它的缓存语义
// （挂载幂等、失败不缓存）没有任何页面级用例能观察到 —— 端到端只会看到"数据读不到"，
// 而读不到既可能是网关拒绝了、也可能是它再也没去问过网关。这里的判据是后者：
// `$mount` 的**调用次数**。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { createRulesReader, RULES_DESCRIPTORS } from "../src/rules-reader.ts";
import { RULES_REMOTE_NAMESPACE } from "../lib/rules-shape.ts";

/** 一次成功回执的命名空间宿主服务（五个方法齐全，`isRulesNamespace` 才认）。 */
function namespaceOf(statsValue: Record<string, unknown>): Record<string, unknown> {
  return {
    stats: async () => ({ ok: true, value: statsValue }),
    rules: async () => ({ ok: true, value: { rules: [] } }),
    lessons: async () => ({ ok: true, value: { lessons: [] } }),
    ruleAction: async () => ({ ok: true, value: { id: "x", action: "arm" } }),
    ruleDetail: async () => ({
      ok: true,
      value: { ok: true, id: "x", evidence: [], nextCursor: null },
    }),
  };
}

/** 客户端上下文替身：`remote` 给挂载入口，`remote.<namespace>` 给挂载后的宿主服务。 */
function ctxOf(
  remote: unknown,
  service?: unknown,
): { get: (name: string, strict?: boolean) => unknown } {
  return {
    get: (name) => {
      if (name === "remote") {
        return remote;
      }
      return name === `remote.${RULES_REMOTE_NAMESPACE}` ? service : undefined;
    },
  };
}

describe("客户端规则读取接口：$mount 的缓存纪律", () => {
  it("挂载成功后不重复挂载（同一次会话里反复拉取只挂一次）", async () => {
    let mounts = 0;
    const remote = {
      $mount: async () => {
        mounts += 1;
        return () => {
          // 撤销器：本用例不关心
        };
      },
    };
    const reader = createRulesReader(ctxOf(remote, namespaceOf({ armed: 1 })));
    assert.ok(reader !== undefined);
    const reads = await Promise.all([reader.stats(), reader.stats(), reader.stats()]);
    for (const value of reads) {
      assert.deepEqual(value, { armed: 1 });
    }
    assert.equal(mounts, 1, "成功之后必须复用那枚 promise，不许每次都问网关");
  });

  it("挂载失败不缓存：下一次读取会重新问网关，失败恢复后即可用", async () => {
    let mounts = 0;
    const remote = {
      $mount: async () => {
        mounts += 1;
        if (mounts <= 2) {
          throw new Error("网关拒绝（版本不匹配）");
        }
        return () => {
          // 撤销器：本用例不关心
        };
      },
    };
    const reader = createRulesReader(ctxOf(remote, namespaceOf({ armed: 1 })));
    assert.ok(reader !== undefined);
    // 前两次都失败，且每次都要重新问网关（缓存住 rejected promise 的实现只会问一次）
    await assert.rejects(async () => reader.stats(), /网关拒绝/u);
    assert.equal(mounts, 1);
    await assert.rejects(async () => reader.stats(), /网关拒绝/u);
    assert.equal(mounts, 2, "失败必须清掉缓存的 promise，否则恢复后永远不再挂载");
    // 第三次网关放行：读取成功，且此后不再重复挂载
    assert.deepEqual(await reader.stats(), { armed: 1 });
    assert.equal(mounts, 3);
    assert.deepEqual(await reader.stats(), { armed: 1 });
    assert.equal(mounts, 3, "成功后重新进入缓存分支");
  });

  it("挂载成功但命名空间服务没挂上 → 抛错（该错误不进挂载缓存，不影响下次读取）", async () => {
    let mounts = 0;
    const remote = {
      $mount: async () => {
        mounts += 1;
        return () => {
          // 撤销器：本用例不关心
        };
      },
    };
    // 第一次：宿主服务缺席（用盒子持有，补上之后再读一次）
    const service: { current: unknown } = { current: null };
    const ctx = {
      get: (name: string) => {
        if (name === "remote") {
          return remote;
        }
        return name === `remote.${RULES_REMOTE_NAMESPACE}` ? service.current : null;
      },
    };
    const reader = createRulesReader(ctx);
    assert.ok(reader !== undefined);
    await assert.rejects(async () => reader.stats(), /未提供/u);
    // 宿主服务补上之后照常可用，且挂载仍是缓存的那一次
    service.current = namespaceOf({ armed: 2 });
    assert.deepEqual(await reader.stats(), { armed: 2 });
    assert.equal(mounts, 1, "服务面缺席不是挂载失败，不该触发重挂");
  });

  it("没有远程通道的部署：返回 undefined（卡片照常渲染，数据那一栏显示读不到）", () => {
    assert.equal(
      createRulesReader({
        get: () => null,
      }),
      undefined,
    );
    assert.equal(createRulesReader({ get: () => ({}) }), undefined, "畸形 remote 保守当作没有");
  });

  it('命名空间少一枚方法 → 抛错并点名缺谁（不是笼统的"未提供"）', async () => {
    const remote = {
      $mount: async () => () => {
        // 撤销器：本用例不关心
      },
    };
    const { ruleDetail: _dropped, ...partial } = namespaceOf({ armed: 1 });
    const reader = createRulesReader(ctxOf(remote, partial));
    assert.ok(reader !== undefined);
    // 五个方法一个都不能少：少一枚就把整条读面判成未提供，且错误文案必须指名道姓，
    // 否则"网关没挂上"与"挂了但宿主是旧版少一枚"两种情况在日志里长得一样。
    await assert.rejects(async () => reader.stats(), /缺 ruleDetail/u);
  });

  it("ruleDetail 的失败回执照原样交回（4xx/5xx 是数据不是异常），由卡片按 ok 分流", async () => {
    const remote = {
      $mount: async () => () => {
        // 撤销器：本用例不关心
      },
    };
    const failure = { ok: false, error: "找不到该规则", status: 404 } as const;
    const reader = createRulesReader(
      ctxOf(remote, { ...namespaceOf({}), ruleDetail: async () => ({ ok: true, value: failure }) }),
    );
    assert.ok(reader !== undefined);
    // 收窄成 RuleDetailReply 的旧签名会把这份回执当成功读，evidence 变 undefined。
    assert.deepEqual(await reader.ruleDetail("ghost"), failure);
  });
});

/** 取某枚方法的 strict codec（descriptor 是客户端贡献的唯一来源）。 */
function codecOf(method: string): { create: () => { parse: (value: unknown) => unknown } } {
  const descriptor = RULES_DESCRIPTORS.find((item) => item.method === method);
  assert.ok(descriptor !== undefined, `缺少 ${method} 的 descriptor`);
  const [parameter] = descriptor.parameters;
  assert.ok(parameter !== undefined, `${method} 缺少 parameters[0]`);
  // type-escape: descriptor codec 静态只暴露最小面，测试只驱动 create/parse
  return parameter.codec as unknown as {
    create: () => { parse: (value: unknown) => unknown };
  };
}

describe("客户端规则读取接口：strict codec 的入参归一", () => {
  it("rules：project 缺失/字符串两种形状；非字符串拒绝", () => {
    const { parse } = codecOf("rules").create();
    assert.deepEqual(parse({}), {});
    assert.deepEqual(parse({ project: "p" }), { project: "p" });
    assert.throws(() => parse({ project: 1 }), /rules request project must be a string/u);
    assert.throws(() => parse(null), /rules request must be an object/u);
  });

  it("lessons：project 与 limit 都可缺省；负数/非有限/非数拒绝", () => {
    const { parse } = codecOf("lessons").create();
    assert.deepEqual(parse({}), {});
    assert.deepEqual(parse({ project: "p", limit: 0 }), { project: "p", limit: 0 });
    assert.deepEqual(parse({ limit: 3 }), { limit: 3 });
    assert.throws(() => parse({ limit: -1 }), /non-negative finite number/u);
    assert.throws(() => parse({ limit: Number.POSITIVE_INFINITY }), /non-negative finite number/u);
    assert.throws(() => parse({ limit: "3" }), /non-negative finite number/u);
  });

  it("rule-action：id/action 必填，statement 可选", () => {
    const { parse } = codecOf("ruleAction").create();
    assert.deepEqual(parse({ id: "x", action: "arm" }), { id: "x", action: "arm" });
    assert.deepEqual(parse({ id: "x", action: "arm", statement: "s" }), {
      id: "x",
      action: "arm",
      statement: "s",
    });
    assert.throws(() => parse({ id: "x" }), /requires string id and action/u);
    assert.throws(
      () => parse({ id: "x", action: "arm", statement: 1 }),
      /statement must be a string/u,
    );
  });

  it("rule-detail：cursor 可缺省，存在时必须是非负整数", () => {
    const { parse } = codecOf("ruleDetail").create();
    assert.deepEqual(parse({ id: "x" }), { id: "x" });
    assert.deepEqual(parse({ id: "x", cursor: 0 }), { id: "x", cursor: 0 });
    assert.throws(() => parse({ id: "x", cursor: -1 }), /non-negative integer/u);
    assert.throws(() => parse({ id: "x", cursor: 1.5 }), /non-negative integer/u);
    assert.throws(() => parse({ cursor: 1 }), /requires a string id/u);
  });
});

describe("客户端规则读取接口：五枚方法的入参与回执", () => {
  it("rules/lessons/ruleDetail/ruleAction 都经命名空间方法并原样交回 value", async () => {
    const calls: { method: string; request: unknown }[] = [];
    const remote = { $mount: async () => (): undefined => undefined };
    const namespace = {
      stats: async () => ({ ok: true, value: { armed: 1 } }),
      rules: async (request: unknown) => {
        calls.push({ method: "rules", request });
        return { ok: true, value: { rules: [] } };
      },
      lessons: async (request: unknown) => {
        calls.push({ method: "lessons", request });
        return { ok: true, value: { lessons: [] } };
      },
      ruleDetail: async (request: unknown) => {
        calls.push({ method: "ruleDetail", request });
        return { ok: true, value: { ok: true, id: "x", evidence: [], nextCursor: null } };
      },
      ruleAction: async (request: unknown) => {
        calls.push({ method: "ruleAction", request });
        return { ok: true, value: { ok: true, id: "x", action: "arm" } };
      },
    };
    const reader = createRulesReader(ctxOf(remote, namespace));
    assert.ok(reader !== undefined);

    assert.deepEqual(await reader.rules(), { rules: [] });
    assert.deepEqual(await reader.rules({ project: "p" }), { rules: [] });
    assert.deepEqual(await reader.lessons(), { lessons: [] });
    assert.deepEqual(await reader.lessons({ limit: 3 }), { lessons: [] });
    assert.deepEqual(await reader.ruleDetail("x"), {
      ok: true,
      id: "x",
      evidence: [],
      nextCursor: null,
    });
    assert.deepEqual(await reader.ruleDetail("x", 4), {
      ok: true,
      id: "x",
      evidence: [],
      nextCursor: null,
    });
    assert.deepEqual(await reader.ruleAction("x", "arm"), { ok: true, id: "x", action: "arm" });
    assert.deepEqual(await reader.ruleAction("x", "arm", "s"), {
      ok: true,
      id: "x",
      action: "arm",
    });
    assert.deepEqual(calls, [
      { method: "rules", request: {} },
      { method: "rules", request: { project: "p" } },
      { method: "lessons", request: {} },
      { method: "lessons", request: { limit: 3 } },
      { method: "ruleDetail", request: { id: "x" } },
      { method: "ruleDetail", request: { id: "x", cursor: 4 } },
      { method: "ruleAction", request: { id: "x", action: "arm" } },
      { method: "ruleAction", request: { id: "x", action: "arm", statement: "s" } },
    ]);
  });

  it("命名空间不是对象 → 错误文案点名（不是对象）", async () => {
    const remote = { $mount: async () => (): undefined => undefined };
    const reader = createRulesReader(ctxOf(remote, 42));
    assert.ok(reader !== undefined);
    await assert.rejects(async () => reader.stats(), /（不是对象）/u);
  });
});

describe("客户端规则读取接口：网关拒绝回执", () => {
  it("ok:false → 抛 `code: message`（五枚方法共用一条判据）", async () => {
    const remote = { $mount: async () => (): undefined => undefined };
    const failure = { ok: false as const, error: { code: "gateway/denied", message: "拒绝" } };
    const namespace = {
      stats: async () => failure,
      rules: async () => failure,
      lessons: async () => failure,
      ruleAction: async () => failure,
      ruleDetail: async () => failure,
    };
    const reader = createRulesReader(ctxOf(remote, namespace));
    assert.ok(reader !== undefined);
    await Promise.all(
      [
        async () => reader.stats(),
        async () => reader.rules(),
        async () => reader.lessons(),
        async () => reader.ruleDetail("x"),
        async () => reader.ruleAction("x", "arm"),
      ].map((read) => assert.rejects(read, /gateway\/denied: 拒绝/u)),
    );
  });
});
