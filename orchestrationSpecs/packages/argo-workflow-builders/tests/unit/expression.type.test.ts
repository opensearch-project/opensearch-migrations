import {expectTypeOf} from "expect-type";
import {
    BaseExpression,
    expr,
    FromParameterExpression,
    INTERNAL,
    makeDirectTypeProxy,
    makeParameterLoop,
    StepOutputSource,
    TaskOutputSource,
    toArgoExpressionString,
    typeToken,
    UnquotedTypeWrapper,
    WorkflowBuilder,
    YamlPlainSafeString
} from '../../src';

describe("expression type contracts", () => {
    it("optional outputs preserve their types and avoid missing member references", () => {
        const step = new FromParameterExpression<"ready" | "pending", StepOutputSource>({
            kind: "steps_output", stepName: "checkpoint", parameterName: "state",
        });
        const state = expr.optionalOutput(step, "pending");
        expectTypeOf(state._resultType).toEqualTypeOf<"ready" | "pending">();
        expect(toArgoExpressionString(state)).toBe(
            "{{=sprig.dig('checkpoint', 'outputs', 'parameters', 'state', 'pending', steps)}}");

        const task = new FromParameterExpression<string, TaskOutputSource>({
            kind: "tasks_output", taskName: "checkpoint", parameterName: "checksum",
        });
        expectTypeOf(expr.optionalOutput(task, "")._resultType).toEqualTypeOf<string>();
        expect(toArgoExpressionString(expr.optionalOutput(task, ""))).toBe(
            "{{=sprig.dig('checkpoint', 'outputs', 'parameters', 'checksum', '', tasks)}}");

        // @ts-expect-error - defaults cannot widen the output type
        expr.optionalOutput(step, "invalid");
        // @ts-expect-error - only step/task outputs can be absent after skipping
        expr.optionalOutput(expr.literal("value"), "");
    });

    it("serialization preserves literal fields, tuple positions and mixed array element types", () => {
        type Payload = {
            enabled: true;
            disabled: false;
            mode: "DELTA";
            flags: readonly [true, false];
            volumes: readonly ({kind: "configMap"; readOnly: true} | {kind: "image"; readOnly: false})[];
        };
        const source = expr.stringToRecord(typeToken<{documentBackfillConfig: Payload}>(), "{}");
        const serialized = expr.serialize(expr.getLoose(source, "documentBackfillConfig"));
        const roundTrip = expr.deserializeRecord(serialized);
        expectTypeOf(roundTrip._resultType).toEqualTypeOf<{
            enabled: true;
            disabled: false;
            mode: "DELTA";
            flags: [true, false];
            volumes: ({kind: "configMap"; readOnly: true} | {kind: "image"; readOnly: false})[];
        }>();
    });

    it("optional outputs retain inference through step and task registration", () => {
        const workflow = WorkflowBuilder.create({k8sResourceName: "optional-output-types"})
            .addTemplate("producer", t => t.addSteps(s => s)
                .addExpressionOutput("checksum", () => "complete")
                .addExpressionOutput("position", () => 1))
            .addTemplate("consumer", t => t.addRequiredInput("checksum", typeToken<string>()).addSteps(s => s))
            .addTemplate("steps", t => t.addSteps(s => s
                .addStep("producer", INTERNAL, "producer")
                .addStep("consumer", INTERNAL, "consumer", c => {
                    const checksum = expr.optionalOutput(c.steps.producer.outputs.checksum, "");
                    expectTypeOf(checksum._resultType).toEqualTypeOf<string>();
                    // @ts-expect-error - a numeric fallback cannot widen a registered string output
                    expr.optionalOutput(c.steps.producer.outputs.checksum, 0);
                    return c.register({checksum});
                })))
            .addTemplate("dag", t => t.addDag(d => d
                .addTask("producer", INTERNAL, "producer")
                .addTask("consumer", INTERNAL, "consumer", c => {
                    const checksum = expr.optionalOutput(c.tasks.producer.outputs.checksum, "");
                    expectTypeOf(checksum._resultType).toEqualTypeOf<string>();
                    // @ts-expect-error - optionalOutput does not parse raw Argo strings into numbers
                    expr.optionalOutput(c.tasks.producer.outputs.position, 0);
                    return c.register({checksum});
                })));
        expectTypeOf(workflow).not.toBeAny();
    });

    it("withoutKey preserves record types and restricts keys; asInt returns a number", () => {
        const records = expr.toArray(expr.makeDict({name: "round", sequenceName: "backfill"}));
        const filtered = expr.withoutKey(records, "sequenceName");
        expectTypeOf(filtered._resultType).toEqualTypeOf<Array<{name: string; sequenceName: string}>>();
        expectTypeOf(filtered._complexity).toEqualTypeOf<"complicatedExpression">();

        // @ts-expect-error - the key must belong to the record type
        expr.withoutKey(records, "misspelledSequenceName");
        // @ts-expect-error - key filtering requires records, not scalar array elements
        expr.withoutKey(expr.literal(["round"]), "length");

        expectTypeOf(expr.asInt(expr.literal("3")))
            .toEqualTypeOf<BaseExpression<number, "complicatedExpression">>();
        // @ts-expect-error - only strings and numbers can be converted
        expr.asInt(expr.literal(true));
    });

    it("expr.literal() produces the correct value/complexity types", () => {
        const a = expr.literal("a");
        const five = expr.literal(5);
        const arr = expr.literal(["a", "b"]);

        expectTypeOf(a).toEqualTypeOf<BaseExpression<string, "govaluate">>();
        expectTypeOf(five).toEqualTypeOf<BaseExpression<number, "govaluate">>();
        expectTypeOf(arr).toEqualTypeOf<BaseExpression<string[], "govaluate">>();
    });

    it("expr.literal() rejects record values", () => {
        // Use expr.makeDict(...) for Argo object dictionaries so the renderer emits
        // sprig.dict(...) instead of naked JSON object syntax inside expressions.
        // @ts-expect-error - record literals must use expr.makeDict(...)
        expr.literal({foo: 2});

        // @ts-expect-error - nested record literals must use expr.makeDict(...)
        expr.literal([{foo: 2}]);
    });

    it("makeDirectTypeProxy rejects string expressions", () => {
        expectTypeOf(makeDirectTypeProxy(expr.literal(5))).toEqualTypeOf<number>();
        expectTypeOf(makeDirectTypeProxy(expr.makeDict({enabled: true})))
            .toEqualTypeOf<{ enabled: boolean }>();
        expectTypeOf(makeDirectTypeProxy(expr.serialize(expr.makeDict({enabled: true}))))
            .toEqualTypeOf<{ enabled: boolean }>();

        // @ts-expect-error - string expressions must use makeStringTypeProxy / yamlSafeString so manifest rendering can escape them
        makeDirectTypeProxy(expr.literal("unsafe-string"));

        new UnquotedTypeWrapper(expr.literal(5));
        new UnquotedTypeWrapper(expr.serialize(expr.makeDict({enabled: true})), "yaml-safe-json");

        // @ts-expect-error - yaml-safe-json wrappers must wrap a toJSON expression
        new UnquotedTypeWrapper(expr.literal(5), "yaml-safe-json");

        // @ts-expect-error - raw unquoted string wrappers are compile-time rejected
        new UnquotedTypeWrapper(expr.concat(expr.literal("unsafe"), expr.literal("-string")));

        expectTypeOf(expr.toBase64YamlSafe(expr.literal("json")))
            .toMatchTypeOf<BaseExpression<YamlPlainSafeString>>();
    });

    it("expr.literal() rejects bare Argo template delimiters", () => {
        const assertCompileTimeRejections = () => {
            const acceptsStringExpression = (_value: BaseExpression<string>) => {};

            // @ts-expect-error - raw Argo template delimiters must use expression helpers
            acceptsStringExpression(expr.literal("{{"));

            // @ts-expect-error - raw Argo template delimiters must use expression helpers
            acceptsStringExpression(expr.literal("}}"));

            // @ts-expect-error - raw Argo template delimiters must use expression helpers
            acceptsStringExpression(expr.literal("{{workflow.name}}"));
        };

        expectTypeOf(expr.literal("plain")).toEqualTypeOf<BaseExpression<string, "govaluate">>();
    });

    it("expr.equals() enforces same-scalar comparisons and returns boolean", () => {
        const a = expr.literal("a");// as SimpleExpression<string>;
        const b = expr.literal("b");
        const five = expr.literal(5);// as SimpleExpression<number>;
        const ten = expr.literal(10);

        const ba = expr.makeDict({});

        // ok: string vs string
        expectTypeOf(expr.equals(a, b)).toEqualTypeOf<BaseExpression<boolean, "govaluate">>();
        // ok: number vs number (complexity type may widen)
        expectTypeOf(expr.equals(five, ten)).toMatchTypeOf<BaseExpression<boolean, any>>();

        // @ts-expect-error — mixed scalar types should be rejected
        expr.equals(five, ba);
        // @ts-expect-error — mixed scalar types should be rejected
        expr.equals(a, five);

        // NOT ok: string vs number must fail to type-check
        // @ts-expect-error — mixed scalar types should be rejected
        expr.equals(a, five);

        // NOT ok: number vs object must fail to type-check
        // @ts-expect-error — non-scalar right-hand side should be rejected
        expr.equals(five, expr.makeDict({obj: true}));
    });

    it("ternary() preserves branch value type and widens complexity", () => {
        const five = expr.literal(5);
        const ten = expr.literal(10);
        const yes = expr.literal("yes");
        const no = expr.literal("no");

        const t = expr.ternary(expr.equals(five, ten), yes, no);
        // value type is string; complexity depends on children
        expectTypeOf(t).toMatchTypeOf<BaseExpression<string, any>>();
    });

    it("path works", () => {
        const obj = expr.makeDict({
            a: expr.makeDict({hello: "world"}),
            b: expr.makeDict({good: "night"}),
            c: expr.toArray(expr.makeDict({c2: expr.makeDict({c3: "foundIt"})}))
        });

        const v1 = expr.jsonPathStrict(expr.recordToString(obj), "c");
        const v2 = expr.index(v1, expr.literal(0));
        const v3 = expr.jsonPathStrict(expr.recordToString(v2), "c2", "c3");
        expectTypeOf(v3).toExtend<BaseExpression<string>>();
        expectTypeOf(v3).not.toBeAny();

        const result = expr.jsonPathStrict(expr.recordToString(obj), "a");
        expectTypeOf(result).toExtend<BaseExpression<{hello: string}>>();
    });

    it("dig infers precise value type and unions in the default type", () => {
        type PerIndices = {
            metadata?: {
                indices: string[];
                loggingConfigurationOverrideConfigMap?: { mode?: string };
            };
        };

        const cfg = expr.cast(expr.makeDict({})).to<PerIndices>();

        // precise type from path ["metadata","indices"] → string[]
        const indices= expr.dig(
            cfg,
            ["metadata", "indices"],
            [] as string[]
        );
        expectTypeOf(indices).not.toBeAny();
        expectTypeOf(indices).toMatchTypeOf<BaseExpression<string[], any>>();
        expectTypeOf<BaseExpression<string[], "complicatedExpression">>().toMatchTypeOf(indices);
        // If your matcher supports exact equality, keep this too:
        // expectTypeOf(indices).toEqualTypeOf<BaseExpression<string[], "complicatedExpression">>();

        // Plain TS assignment check (compile-time only)
        const _ok: BaseExpression<string[]> = indices; // should compile

        // Negative: wrong target type must fail
        // @ts-expect-error - BaseExpression<string[]> is NOT assignable to BaseExpression<number[]>
        const _nope: BaseExpression<number[]> = indices;



        // default can be a raw literal (must be string[])
        const t2 = expr.dig(cfg, ["metadata", "indices"] as const, [] as string[]);
        expectTypeOf(t2).toExtend<BaseExpression<string[]>>();

        // works when source is Serialized<T> (e.g., JSON string → fromJSON)
        const cfgSerialized = expr.recordToString(cfg); // BaseExpression<string> & BaseExpression<Serialized<PerIndices>>
        const t3 = expr.dig(
            expr.deserializeRecord(cfgSerialized),
            ["metadata", "indices"] as const,
            [] as string[]
        );
        expectTypeOf(t3).toExtend<BaseExpression<string[]>>();

        // A default can intentionally differ from the path type. Runtime sprig.dig
        // returns either the value at the path or the default when the path is absent.
        const t4 = expr.dig(cfg, ["metadata", "indices"] as const, expr.literal("nope"));
        expectTypeOf(t4).toExtend<BaseExpression<string[] | string>>();

        // another shape: optional nested string with default
        type Obj = { a?: { hello?: string } };
        const o = expr.cast(expr.makeDict({})).to<Obj>();
        const v = expr.dig(o, ["a", "hello"] as const, "world");
        expectTypeOf(v).toExtend<BaseExpression<string>>();

        // unknown key is rejected by the tuple path typing
        // @ts-expect-error "metadatas" is not a valid key
        expr.dig(cfg, ["metadatas", "indices"] as const, [] as string[]);
    });

    it("withParam hybrid loop items cannot be serialized directly", () => {
        const wf = WorkflowBuilder.create({ k8sResourceName: "withparam-hybrid-negative" })
            .addTemplate("consumer", t => t
                .addRequiredInput("payload", typeToken<{ name: string; nested: { value: string } }>())
                .addSteps(s => s)
            )
            .addTemplate("main", t => t
                .addSteps(s => s
                    .addStep("loop", INTERNAL, "consumer", c => c.register({
                        // @ts-expect-error - withParam hybrid item must be normalized before serialize
                        payload: expr.serialize(c.item),
                    }), {
                        loopWith: makeParameterLoop(
                            expr.toArray(expr.makeDict({name: "a", nested: expr.makeDict({value: "b"})}))
                        )
                    })
                )
            );

        expectTypeOf(wf).not.toBeAny();
    });

    it("scopeRoot exposes Argo scope maps to typed expressions", () => {
        type StepsScope = {
            tryApply: {
                status: string;
                outputs: {
                    parameters: Record<string, string>;
                };
            };
        };

        const steps = expr.scopeRoot<StepsScope>("steps");
        const status = expr.dig(steps, ["tryApply", "status"], expr.literal(""));
        const checksum = expr.dig(
            steps,
            ["tryApply", "outputs", "parameters", "currentConfigChecksum"],
            expr.literal("")
        );
        const condition = expr.and(
            expr.equals(status, expr.literal("Succeeded")),
            expr.not(expr.equals(checksum, expr.literal("desired")))
        );

        expectTypeOf(status).toExtend<BaseExpression<string>>();
        expectTypeOf(checksum).toExtend<BaseExpression<string>>();
        expectTypeOf(condition).toExtend<BaseExpression<boolean, "complicatedExpression">>();
        expect(toArgoExpressionString(condition)).toEqual(
            "{{=sprig.dig('tryApply', 'status', '', steps) == 'Succeeded' && !(sprig.dig('tryApply', 'outputs', 'parameters', 'currentConfigChecksum', '', steps) == 'desired')}}"
        );
    });

    it("jsonPath outputs cannot be passed to deserializeRecord", () => {
        const src = expr.recordToString(expr.makeDict({
            outer: expr.makeDict({inner: "x"}),
            raw: "{\"a\":1}"
        }));

        // @ts-expect-error - fromJSON(jsonpath(...)) is disallowed
        expr.deserializeRecord(expr.jsonPathStrict(src, "outer"));

        // @ts-expect-error - fromJSON(jsonpath(...)) is disallowed, even with serialized hint
        expr.deserializeRecord(expr.jsonPathStrictSerialized(src, "outer"));
    });
});
