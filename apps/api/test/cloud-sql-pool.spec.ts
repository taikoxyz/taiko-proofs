const connectors: Array<{ getOptions: jest.Mock; close: jest.Mock; tag: string }> = [];
const probeConnect = jest.fn();
let getOptionsBehaviour: (tag: string) => Promise<unknown> = (tag) =>
  Promise.resolve({ stream: () => `${tag}-socket` });

jest.mock("@google-cloud/cloud-sql-connector", () => ({
  AuthTypes: { IAM: "IAM" },
  IpAddressTypes: { PUBLIC: "PUBLIC" },
  Connector: jest.fn().mockImplementation(() => {
    const tag = `connector-${connectors.length + 1}`;
    const connector = {
      tag,
      getOptions: jest.fn().mockImplementation(() => getOptionsBehaviour(tag)),
      close: jest.fn()
    };
    connectors.push(connector);
    return connector;
  })
}));

jest.mock("@vercel/functions", () => ({ attachDatabasePool: jest.fn() }));

jest.mock("pg", () => ({
  Client: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    connect: probeConnect,
    query: jest.fn().mockResolvedValue({ rows: [] }),
    end: jest.fn().mockResolvedValue(undefined)
  })),
  Pool: jest.fn().mockImplementation((options: { stream: () => string }) => {
    const listeners: Record<string, (arg: unknown) => void> = {};
    return {
      options,
      listeners,
      on: jest.fn((event: string, fn: (arg: unknown) => void) => {
        listeners[event] = fn;
      }),
      end: jest.fn().mockResolvedValue(undefined)
    };
  })
}));

import { RENEW_BEFORE_EXPIRY_MS, createCloudSqlPool } from "../src/database/cloud-sql-pool";

// No Workload Identity config: expiry is unknown, so a 55-minute lifetime is assumed.
const CONFIG = {
  instanceConnectionName: "p:r:i",
  iamUser: "sa@p.iam",
  database: "taikoproofs",
  poolMax: 5,
  workloadIdentity: null
};
const START = 1_000_000;
const LIFETIME = 55 * 60_000;
const RENEW_AT = START + LIFETIME - RENEW_BEFORE_EXPIRY_MS;

type MockPool = {
  options: { stream: () => string };
  listeners: Record<string, (arg: unknown) => void>;
};
const asMock = (pool: unknown) => pool as MockPool;

describe("createCloudSqlPool", () => {
  beforeEach(() => {
    connectors.length = 0;
    probeConnect.mockReset().mockResolvedValue(undefined);
    getOptionsBehaviour = (tag) => Promise.resolve({ stream: () => `${tag}-socket` });
    jest.useFakeTimers({ now: START });
  });
  afterEach(() => jest.useRealTimers());

  it("probes once, routes sockets through the connector, and guards every client", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    const pool = asMock(cloudSql.pool);
    expect(probeConnect).toHaveBeenCalledTimes(1);
    expect(pool.options.stream()).toBe("connector-1-socket");

    const client = { on: jest.fn() };
    pool.listeners.connect(client);
    expect(client.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(pool.listeners.error).toEqual(expect.any(Function));
  });

  it("keeps the connector until it is close to expiry", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    await cloudSql.ensureFresh(RENEW_AT - 1);
    expect(connectors).toHaveLength(1);
  });

  it("renews near expiry, switches sockets, and closes the old connector later", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    await cloudSql.ensureFresh(RENEW_AT);
    expect(connectors).toHaveLength(2);
    expect(asMock(cloudSql.pool).options.stream()).toBe("connector-2-socket");
    expect(connectors[0].close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60_000);
    expect(connectors[0].close).toHaveBeenCalledTimes(1);
    expect(connectors[1].close).not.toHaveBeenCalled();
  });

  it("shares one renewal between concurrent requests", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    await Promise.all([cloudSql.ensureFresh(RENEW_AT), cloudSql.ensureFresh(RENEW_AT)]);
    expect(connectors).toHaveLength(2);
  });

  it("keeps serving with the current connector when a renewal fails before hard expiry", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    probeConnect.mockRejectedValueOnce(new Error("login failed"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(cloudSql.ensureFresh(RENEW_AT)).resolves.toBeUndefined();
    warn.mockRestore();
    expect(connectors[1].close).toHaveBeenCalledTimes(1);
    expect(asMock(cloudSql.pool).options.stream()).toBe("connector-1-socket");
  });

  it("fails the request when renewal fails and the credentials are about to expire", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    probeConnect.mockRejectedValueOnce(new Error("login failed"));
    await expect(cloudSql.ensureFresh(START + LIFETIME - 60_000)).rejects.toThrow("login failed");
  });

  it("abandons a stalled renewal so the next request starts a new one", async () => {
    const cloudSql = await createCloudSqlPool(CONFIG);
    let release: (value: unknown) => void = () => undefined;
    getOptionsBehaviour = (tag) =>
      tag === "connector-2"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve({ stream: () => `${tag}-socket` });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    const stalled = cloudSql.ensureFresh(RENEW_AT);
    await jest.advanceTimersByTimeAsync(15_000);
    await expect(stalled).resolves.toBeUndefined();
    expect(asMock(cloudSql.pool).options.stream()).toBe("connector-1-socket");

    await cloudSql.ensureFresh(RENEW_AT);
    expect(connectors).toHaveLength(3);
    expect(asMock(cloudSql.pool).options.stream()).toBe("connector-3-socket");

    // The abandoned attempt finishing late must not replace the newer connector.
    release({ stream: () => "connector-2-socket" });
    await jest.advanceTimersByTimeAsync(0);
    expect(asMock(cloudSql.pool).options.stream()).toBe("connector-3-socket");
    expect(connectors[1].close).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not close the connector when loading its options fails", async () => {
    getOptionsBehaviour = () => Promise.reject(new Error("sts denied"));
    await expect(createCloudSqlPool(CONFIG)).rejects.toThrow("sts denied");
    expect(connectors[0].close).not.toHaveBeenCalled();
  });

  it("closes the connector when the first probe fails", async () => {
    probeConnect.mockRejectedValueOnce(new Error("no route"));
    await expect(createCloudSqlPool(CONFIG)).rejects.toThrow("no route");
    expect(connectors[0].close).toHaveBeenCalledTimes(1);
  });
});
