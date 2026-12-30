import {
    AggregateType,
    ArgoWithParamHybridBrand,
    DeepWiden,
    MissingField,
    NonSerializedPlainObject,
    Primitive,
    PlainObject,
    Serialized
} from "./plainObject";
import {StripUndefined, TaskType, typeToken, TypeToken} from "./sharedTypes";
import {ConfigMapKeySelector, InputParamDef, OutputParamDef} from "./parameterSchemas";
import {assertNoBareTemplateString, NoBareTemplateString} from "./templateLiteralGuard";

export type ExpressionType = "govaluate" | "complicatedExpression";

export abstract class BaseExpression<T extends PlainObject, C extends ExpressionType = ExpressionType> {
    readonly _resultType!: T; // phantom only
    readonly _complexity!: C; // phantom only
    constructor(public readonly kind: string) {}
}

export type SimpleExpression<T extends PlainObject> = BaseExpression<T, "govaluate">;
export type TemplateExpression<T extends PlainObject> = BaseExpression<T, "complicatedExpression">;

// Helper type to allow both literal values and expressions
export type AllowLiteralOrExpression<T extends PlainObject, C extends ExpressionType = ExpressionType> =
    T | BaseExpression<T, C>;

export type AllowSerializedAggregateOrPrimitiveExpressionOrLiteral<T extends PlainObject, C extends ExpressionType = ExpressionType> =
    [T] extends [AggregateType]
        ? BaseExpression<Serialized<T>, C>
        : T | BaseExpression<T, C>;

export function isExpression(v: unknown): v is BaseExpression<any, any> {
    return v instanceof BaseExpression;
}

export function toExpression<T extends PlainObject, C extends ExpressionType>(
    v: AllowLiteralOrExpression<T, C>
): BaseExpression<T, C> {
    return isExpression(v) ? v : widenComplexity(new LiteralExpression(v as T));
}

type Scalar = number | string;
type ResultOf<E> = E extends BaseExpression<infer U, any> ? U : never;
type ExprC<E> = E extends BaseExpression<any, infer C> ? C : never;
export type IsAny<T> = 0 extends (1 & T) ? true : false;
export type NoAny<T> = IsAny<ResultOf<T>> extends true ? never : T;

type WidenComplexity2<A extends ExpressionType, B extends ExpressionType> =
    A extends "complicatedExpression" ? "complicatedExpression" :
        B extends "complicatedExpression" ? "complicatedExpression" : "govaluate";
type WidenComplexity3<A extends ExpressionType, B extends ExpressionType, C extends ExpressionType> = WidenComplexity2<WidenComplexity2<A,B>, C>;
type WidenExpressionComplexity2<L, R> = WidenComplexity2<ExprC<L>, ExprC<R>>;
type WidenExpressionComplexity3<A, B, C> = WidenComplexity3<ExprC<A>, ExprC<B>, ExprC<C>>;

export function widenComplexity<
    T extends PlainObject,
    C extends ExpressionType="complicatedExpression"
>(
    v: BaseExpression<T, any>
): BaseExpression<T, C> {
    return v as BaseExpression<T, C>;
}

export type UnquotedWrapperMode = "raw-non-string" | "yaml-safe-json";
type RawUnquotedValue = Exclude<NonSerializedPlainObject, string> | Serialized<Exclude<NonSerializedPlainObject, string>>;

declare const __toJsonExpressionBrand: unique symbol;
export type ToJsonExpression<T extends PlainObject, C extends ExpressionType = ExpressionType> =
    BaseExpression<T, C> & { readonly [__toJsonExpressionBrand]: true };

function isToJsonExpression(value: BaseExpression<PlainObject, ExpressionType>): value is ToJsonExpression<any, any> {
    return value.kind === "function" && (value as { functionName?: string }).functionName === "toJSON";
}

export class UnquotedTypeWrapper<T extends PlainObject> extends BaseExpression<T, "complicatedExpression"> {
    constructor(value: BaseExpression<T, ExpressionType> & BaseExpression<RawUnquotedValue, ExpressionType>, mode?: "raw-non-string");
    constructor(value: ToJsonExpression<T | Serialized<T>, ExpressionType>, mode: "yaml-safe-json");
    constructor(
        public readonly value: BaseExpression<PlainObject, ExpressionType>,
        _mode: UnquotedWrapperMode = "raw-non-string"
    ) {
        super("strip_surrounding_quotes_in_serialized_output");
    }
}

declare const __yamlPlainSafeStringBrand: unique symbol;
export type YamlPlainSafeString = string & { readonly [__yamlPlainSafeStringBrand]: true };

/** Marks a string expression that is already safe for normal YAML scalar serialization. */
export class YamlPlainSafeStringExpression<
    E extends BaseExpression<string, CE>,
    CE extends ExpressionType = ExprC<E>
> extends BaseExpression<YamlPlainSafeString, CE> {
    constructor(public readonly source: E) {
        super("yaml_plain_safe_string");
    }
}

export class LiteralExpression<T extends PlainObject>
    extends BaseExpression<T, "govaluate"> {
    public readonly value: T;

    constructor(value: T) {
        super("literal");
        assertNoBareTemplateString(value, "expr.literal");
        this.value = value;
    }
}

export class AsStringExpression<
    E extends BaseExpression<any, CE>,
    CE extends ExpressionType = ExprC<E>
> extends BaseExpression<string, CE> {
    constructor(public readonly source: E) {
        super("as_string");
    }
}

export class ConcatExpression<
    ES extends readonly BaseExpression<string | number | boolean, any>[]
> extends BaseExpression<string, "govaluate"> {
    constructor(public readonly expressions: ES, public readonly separator?: string) {
        super("concat");
    }
}

export class TernaryExpression<
    OutT extends PlainObject,
    B extends BaseExpression<boolean, CB>,
    L extends BaseExpression<OutT, CL>,
    R extends BaseExpression<OutT, CR>,
    CB extends ExpressionType = ExprC<B>,
    CL extends ExpressionType = ExprC<L>,
    CR extends ExpressionType = ExprC<R>,
    C extends ExpressionType = WidenComplexity3<CB, CL, CR>
> extends BaseExpression<OutT, C> {
    constructor(
        public readonly condition: B,
        public readonly whenTrue:  L,
        public readonly whenFalse: R
    ) {
        super("ternary");
    }
}

export class ComparisonExpression<
    T extends number | string,
    L extends BaseExpression<T, CL>,
    R extends BaseExpression<T, CR>,
    CL extends ExpressionType = ExprC<L>,
    CR extends ExpressionType = ExprC<R>,
    C extends ExpressionType = WidenComplexity2<CL, CR>
> extends BaseExpression<boolean, C> {
    constructor(
        public readonly operator: "==" | "!=" | "<" | ">" | "<=" | ">=",
        public readonly left: L,
        public readonly right: R
    ) {
        super("comparison");
    }
}

export class InfixExpression<
    T extends PlainObject,
    CL extends ExpressionType,
    CR extends ExpressionType
> extends BaseExpression<T, WidenExpressionComplexity2<CL, CR>> {
    constructor(
        public readonly operator: "+" | "-" | "*" | "/" | "%" | "||" | "&&" | "in",
        public readonly left: BaseExpression<any, CL>,
        public readonly right: BaseExpression<any, CR>,
        phantom?: TypeToken<T>
    ) {
        super("infix");
    }
}

type PlainRecord = Record<string, PlainObject>;
export type NonRecordLiteral = Primitive | readonly NonRecordLiteral[];
type ResultOfExpr<E> = E extends BaseExpression<infer U, any> ? U : never;
type KeysOfUnion<T> = T extends any ? keyof T : never;
type MembersWithKey<T, K extends PropertyKey> =
    T extends any ? (K extends keyof T ? T : never) : never;

// Deeply exclude `undefined` from expression object results. Optional TS fields model
// absent JSON keys in these Argo values; downstream expression helpers should not
// carry `undefined` as a possible serialized value.
type DeepStripUndefined<T> =
// keep MissingField as-is
    T extends MissingField ? MissingField :
        // Serialized payload preserved; scrub inside the payload
        T extends Serialized<infer U> ? Serialized<DeepStripUndefined<Exclude<U, undefined>>> :
            // Preserve tuple positions and the array's readonly modifier.
            T extends readonly unknown[] ? { [K in keyof T]: DeepStripUndefined<Exclude<T[K], undefined>> } :
                // objects (including records)
                T extends object ? { [K in keyof T]-?: DeepStripUndefined<Exclude<T[K], undefined>> } :
                    // primitives / strings / numbers / booleans
                    Exclude<T, undefined>;

export class RecordGetExpression<
    E extends BaseExpression<PlainRecord, any>,
    // infer T from E's result
    T extends PlainRecord = ResultOfExpr<E>,
    // const generic preserves literal-ness for editor autocomplete
    const K extends Extract<keyof NonMissing<T>, string> = Extract<keyof NonMissing<T>, string>
> extends BaseExpression<SegmentsValueStrict<T, readonly [K]>, "complicatedExpression"> {
    constructor(public readonly source: E, public readonly key: K) {
        super("get");
    }
}

// Helper types for dict operations
type NormalizeValue<V> =
    V extends BaseExpression<infer U, infer C> ? BaseExpression<U, C> :
        V extends NonRecordLiteral ? SimpleExpression<DeepWiden<V>> :
            never;

type NormalizeRecord<R extends Record<string, unknown>> = {
    [K in keyof R]: NormalizeValue<R[K]>;
};

type ResultRecord<N extends Record<string, BaseExpression<any, any>>> = {
    [K in keyof N]: ResultOf<N[K]>;
};

type ComplexityOfRecord<N extends Record<string, BaseExpression<any, any>>> =
    Extract<N[keyof N], BaseExpression<any, "complicatedExpression">> extends never
        ? "govaluate"
        : "complicatedExpression";

type Keys<A, B> = keyof A | keyof B;

type MergeTwo<A extends Record<string, any>, B extends Record<string, any>> = {
    [K in Keys<A, B>]:
    K extends keyof B
        ? (K extends keyof A ? A[K] | B[K] : B[K])
        : (K extends keyof A ? A[K] : never)
};

export class DictMakeExpression<
    N extends Record<string, BaseExpression<any, any>>
> extends BaseExpression<ResultRecord<N>, ComplexityOfRecord<N>> {
    constructor(public readonly entries: N) {
        super("dict_make");
    }
}

// Helper for dig
// Stop on arrays; recurse only on plain object keys.
type DictKeySegmentsCore<T> =
    T extends readonly any[] ? readonly [] :
        T extends object
            ? {
                [K in Extract<keyof T, string>]:
                readonly [K] | readonly [K, ...DictKeySegmentsCore<PropTypeNoUndef<T, K>>]
            }[Extract<keyof T, string>]
            : readonly [];

// JSON path helper types
export class RecordFieldSelectExpression<T, P, E> extends BaseExpression<any, "complicatedExpression"> {
    constructor(public readonly source: E, public readonly path: P) {
        super("path");
    }
}

type AnyTrue<U> = Extract<U, true> extends never ? false : true;
type MissingInAny<T, K extends PropertyKey> =
    AnyTrue<T extends any ? (K extends keyof T ? false : true) : never>;
type OptionalInAny<T, K extends PropertyKey> =
    AnyTrue<T extends any ? (K extends keyof T ? ({} extends Pick<T, K> ? true : false) : false) : never>;
export type NonMissing<T> = Exclude<T, MissingField>;
type HasMissing<T> = Extract<T, MissingField> extends never ? false : true;
type PropTypeNoUndef<T, K extends PropertyKey> =
    T extends any
        ? (K extends keyof T ? StripUndefined<T[K]> : never)
        : never;
type SegKey<T> = Extract<keyof T, string>;
type IsTuple<A> = A extends readonly [...infer _T] ? true : false;
type SegsFor<T> =
    T extends readonly (infer U)[]
        ? readonly [number, ...SegsFor<U>] | readonly [number]
        : T extends object
            ? {
                [K in SegKey<T>]:
                readonly [K, ...SegsFor<T[K]>] | readonly [K]
            }[SegKey<T>]
            : readonly [];
export type KeySegments<T> = SegsFor<NonMissing<T>>;
type BoolOr<A extends boolean, B extends boolean> =
    A extends true ? true : B extends true ? true : false;
type IsTupleIndexStrict<T, I> =
    IsTuple<T> extends true
        ? I extends number
            ? T extends readonly [...infer Tup]
                ? Extract<I, keyof Tup> extends never ? false : true
                : false
            : false
        : false;
type NextMissingAfterProp<T, K extends PropertyKey, Acc extends boolean> =
    BoolOr<Acc, BoolOr<OptionalInAny<T, K>, MissingInAny<T, K>>>;
type NextMissingAfterIndex<T, I, Acc extends boolean> =
    IsTupleIndexStrict<T, I> extends true ? Acc : true;
type ValueAtSegsStrict<T, S extends readonly unknown[]> =
    S extends []
        ? T
        : S extends readonly [infer H, ...infer R]
            ? H extends number
                ? T extends readonly (infer U)[]
                    ? ValueAtSegsStrict<U, Extract<R, readonly unknown[]>>
                    : never
                : H extends keyof T
                    ? ValueAtSegsStrict<T[H], Extract<R, readonly unknown[]>>
                    : never
            : never;
export type SegmentsValueStrict<T, S extends readonly unknown[]> =
    ValueAtSegsStrict<NonMissing<T>, S>;
type MaybeMissing<Flag extends boolean, V> =
    Flag extends true ? V | MissingField : V;
type ValueAtSegsMissing<
    T,
    S extends readonly unknown[],
    AccMissing extends boolean
> =
    S extends []
        ? MaybeMissing<AccMissing, T>
        : S extends readonly [infer H, ...infer R]
            ? H extends number
                ? T extends readonly (infer U)[]
                    ? ValueAtSegsMissing<U, Extract<R, readonly unknown[]>, NextMissingAfterIndex<T, H, AccMissing>>
                    : MissingField
                : H extends PropertyKey
                    ? ValueAtSegsMissing<
                        PropTypeNoUndef<T, H>,
                        Extract<R, readonly unknown[]>,
                        NextMissingAfterProp<T, H, AccMissing>
                    >
                    : MissingField
            : never;
export type SegmentsValueMissing<T, S extends readonly unknown[]> =
    ValueAtSegsMissing<NonMissing<T>, S, HasMissing<T>>;
type DigValue<
    T extends Record<string, PlainObject>,
    S extends readonly unknown[]
> =
    DeepWiden<
        NonMissing<
            SegmentsValueMissing<
                UnwrapSerialize<NonMissing<T>>,
                S
            >
        >
    >;


type ElemFromArrayExpr<A extends BaseExpression<any[], any>> =
    ResultOf<A> extends (infer U)[] ? Extract<U, PlainObject> : never;

export class ArrayWithoutKeyExpression<T extends PlainRecord> extends BaseExpression<T[], "complicatedExpression"> {
    constructor(public readonly array: BaseExpression<T[]>, public readonly key: Extract<keyof T, string>) {
        super("array_without_key");
    }
}

export class ArrayIndexExpression<
    A extends BaseExpression<any[], CA>,
    I extends BaseExpression<number, CI>,
    CA extends ExpressionType = ExprC<A>,
    CI extends ExpressionType = ExprC<I>,
    Elem extends PlainObject = ElemFromArrayExpr<A>,
    C extends ExpressionType = WidenComplexity2<CA, CI>
> extends BaseExpression<Elem, C> {
    constructor(public readonly array: A, public readonly index: I) {
        super("array_index");
    }
}

type WidenComplexityOfArray<ES extends readonly BaseExpression<any, any>[]> =
    Extract<ExprC<ES[number]>, "complicatedExpression"> extends never
        ? "govaluate"
        : "complicatedExpression";

export class ArrayMakeExpression<
    ES extends readonly BaseExpression<any, any>[],
    Elem extends PlainObject = ResultOf<ES[number]>
> extends BaseExpression<Elem[], WidenComplexityOfArray<ES>> {
    constructor(public readonly elements: ES) {
        super("array_make");
    }
}

export type ParameterSource =
    | { kind: "workflow", parameterName: string }
    | { kind: "input", parameterName: string }
    | { kind: "steps_output", stepName: string, parameterName: string }
    | { kind: "tasks_output", taskName: string, parameterName: string };

export type WorkflowParameterSource = { kind: "workflow", parameterName: string };
export type InputParameterSource = { kind: "input", parameterName: string };
export type StepOutputSource = { kind: "steps_output", stepName: string, parameterName: string }
export type TaskOutputSource = { kind: "tasks_output", taskName: string, parameterName: string };

export type WORKFLOW_VALUES =
    "name"
    | "namespace"
    | "mainEntrypoint"
    | "serviceAccountName"
    | "uid"
    | "labels.json"
    | "creationTimestamp"
    | "priority"
    | "duration"
    | "scheduledTime";

export type WrapSerialize<T extends PlainObject> = T extends string ? T : Serialized<T>;
export type UnwrapSerialize<T extends PlainObject> = T extends Serialized<infer U> ? U : T;
type ConditionalWrap<T extends PlainObject, S extends ParameterSource> =
    S extends WorkflowParameterSource | InputParameterSource ? WrapSerialize<T> : T;

export class FromParameterExpression<
    T extends PlainObject,
    S extends ParameterSource
> extends BaseExpression<ConditionalWrap<T, S>, "govaluate"> {
    constructor(
        public readonly source: S,
        public readonly _paramDef?: InputParamDef<T, any> | OutputParamDef<T>
    ) {
        super("parameter");
    }
}

export class TaskDataExpression<T extends PlainObject> extends BaseExpression<T, "govaluate"> {
    constructor(public readonly taskType: TaskType, public readonly name: string, public readonly key: string) {
        super("task_data");
    }
}

export type ScopeRootName = "inputs" | "steps" | "tasks" | "workflow";

export class ScopeRootExpression<T extends Record<string, any>> extends BaseExpression<T, "govaluate"> {
    constructor(public readonly name: ScopeRootName) {
        super("scope_root");
    }
}

export class WorkflowValueExpression extends BaseExpression<string, "govaluate"> {
    constructor(public readonly variable: WORKFLOW_VALUES) {
        super("workflow_value");
    }
}

export class LoopItemExpression<T extends PlainObject>
    extends BaseExpression<T, "complicatedExpression"> {
    constructor() {
        super("loop_item");
    }
}

export class TemplateReplacementExpression extends BaseExpression<string, "complicatedExpression"> {
    constructor(public readonly template: string,
                public readonly replacements: Record<string, BaseExpression<string>>) {
        super("fillTemplate");
    }
}

type UnwrapSerialized<T> = T extends Serialized<infer U>
    ? U
    : T extends PlainObject
        ? T
        : never;

type JsonPathExpressionBrand = {
    readonly __jsonPathExpressionBrand: true;
};

// Outbound boundary normalization for expr.serialize/toJSON:
// unwrap nested Serialized<...> markers so we serialize the logical payload once
// instead of producing doubly-serialized nested fields.
type NormalizeSerializedForToBoundary<T extends PlainObject> =
    PlainObject extends T ? T :
    T extends Serialized<infer U>
        ? U
        : T extends readonly PlainObject[]
            ? {
                -readonly [K in keyof T]:
                T[K] extends PlainObject ? NormalizeSerializedForToBoundary<T[K]> : never
            }
            : T extends Record<string, PlainObject>
                ? {
                    [K in keyof T]: NormalizeSerializedForToBoundary<T[K]>
                }
                : T;
type SerializedBoundaryResult<R extends PlainObject> =
    Serialized<NormalizeSerializedForToBoundary<R>>;

type RejectWithParamHybridForSerialize<T extends PlainObject> =
    T extends ArgoWithParamHybridBrand ? never : T;

type ExtractTemplatePlaceholders<T extends string> =
    T extends `${string}{{${infer Placeholder}}}${infer Rest}`
        ? Placeholder | ExtractTemplatePlaceholders<Rest>
        : never;

type TemplateReplacements<T extends string> = {
    [K in ExtractTemplatePlaceholders<T>]: AllowLiteralOrExpression<string>;
};

type NormalizedReplacements<T extends string> = {
    [K in ExtractTemplatePlaceholders<T>]: BaseExpression<string>;
};

export class FunctionExpression<
    ResultT extends PlainObject,
    InputT extends PlainObject,
    CIn extends ExpressionType = "complicatedExpression",
    COut extends ExpressionType = "complicatedExpression",
    InputExpressionsT extends readonly BaseExpression<InputT, CIn>[] = readonly BaseExpression<InputT, CIn>[]
> extends BaseExpression<ResultT, COut> {
    constructor(
        public readonly functionName: string,
        public readonly args: InputExpressionsT,
        // convenience args for callers that would rather infer types
        _typeToken?: TypeToken<ResultT>
    ) {
        super("function");
    }
}

// Helper types for toArray
type NormalizeOne<E> =
    E extends BaseExpression<infer U, infer C> ? BaseExpression<U, C>
        : E extends NonRecordLiteral ? SimpleExpression<DeepWiden<E>>
            : never;
type NormalizeTuple<ES extends readonly unknown[]> = {
    [K in keyof ES]: NormalizeOne<ES[K]>;
};
type ElemOfNormalized<ES extends readonly unknown[]> =
    ResultOf<NormalizeTuple<ES>[number]>;
type ComplexityOfNormalized<ES extends readonly unknown[]> =
    WidenComplexityOfArray<
        Extract<NormalizeTuple<ES>, readonly BaseExpression<any, any>[]>
    >;

function fn<
    R extends PlainObject,
    CIn extends ExpressionType = "complicatedExpression",
    COut extends ExpressionType = CIn
>(
    name: string,
    ...args: BaseExpression<any, CIn>[]
) {
    return new FunctionExpression<R, any, CIn, COut, typeof args>(name, args);
}

export type ExpressionTemplateValue<T extends PlainObject> =
    | BaseExpression<T, any>
    | (
        T extends readonly (infer U)[]
            ? readonly ExpressionTemplateValue<Extract<U, PlainObject>>[]
            : T extends Record<string, PlainObject | undefined>
                ? { [K in keyof T]?: ExpressionTemplateValue<Extract<T[K], PlainObject>> }
                : T
    );

// Literal static values like `{"foo": 1}` don't work within expressions.
// They first need to be converted into something like `sprig.dig("foo", 1...)`
// This function makes that conversion recursively so that we can mix them together..
function templateValueToExpression(
    value: unknown
): BaseExpression<any, "complicatedExpression"> {
    if (isExpression(value)) {
        return widenComplexity(value);
    }

    if (Array.isArray(value)) {
        return new ArrayMakeExpression(
            value.map(v => templateValueToExpression(v)) as BaseExpression<any, any>[]
        ) as unknown as BaseExpression<any, "complicatedExpression">;
    }

    if (value !== null && typeof value === "object") {
        const entries = Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => [k, templateValueToExpression(v)])
        ) as Record<string, BaseExpression<PlainObject, any>>;
        return new DictMakeExpression(entries) as unknown as BaseExpression<any, "complicatedExpression">;
    }

    return widenComplexity(toExpression(value as NonRecordLiteral)) as BaseExpression<any, "complicatedExpression">;
}

function _segmentsToPath(segs: readonly unknown[]): string {
    return segs.map(s => typeof s === "number" ? `[${s}]` : String(s)).join(".");
}

class ExprBuilder {
    // Core functions
    literal<T extends NonRecordLiteral>(v: T & NoBareTemplateString<T>): SimpleExpression<DeepWiden<T>> {
        return new LiteralExpression<DeepWiden<T>>(v as unknown as DeepWiden<T>);
    }

    asString<E extends BaseExpression<any, any>>(e: E): BaseExpression<string, ExprC<E>> {
        return new AsStringExpression(e);
    }

    cast<FROM extends AllowLiteralOrExpression<any, any>>(v: FROM) {
        return {
            to<TO extends PlainObject>(): BaseExpression<TO, ExprC<FROM>> {
                return v as unknown as BaseExpression<TO, ExprC<FROM>>;
            }
        };
    }

    // Logical
    ternary<
        B extends AllowLiteralOrExpression<boolean, any>,
        L extends AllowLiteralOrExpression<any, any>,
        R extends AllowLiteralOrExpression<ResultOf<L>, any>
    >(cond: B, whenTrue: L, whenFalse: R): BaseExpression<ResultOf<L>, WidenComplexity3<ExprC<B>, ExprC<L>, ExprC<R>>>;
    ternary<
        B extends AllowLiteralOrExpression<boolean, any>,
        R extends AllowLiteralOrExpression<any, any>,
        L extends AllowLiteralOrExpression<ResultOf<R>, any>
    >(cond: B, whenTrue: L, whenFalse: R): BaseExpression<ResultOf<R>, WidenComplexity3<ExprC<B>, ExprC<L>, ExprC<R>>>;
    ternary(cond: any, whenTrue: any, whenFalse: any): BaseExpression<any, any> {
        return new TernaryExpression(cond, whenTrue, whenFalse);
    }

    equals: {
        <L extends AllowLiteralOrExpression<number, any>, R extends AllowLiteralOrExpression<number, any>>(
            l: NoAny<L>, r: NoAny<R>
        ): BaseExpression<boolean, WidenExpressionComplexity2<L, R>>;
        <L extends AllowLiteralOrExpression<string, any>, R extends AllowLiteralOrExpression<string, any>>(
            l: NoAny<L>, r: NoAny<R>
        ): BaseExpression<boolean, WidenExpressionComplexity2<L, R>>;
    } = <
        T extends Scalar,
        L extends AllowLiteralOrExpression<T, any>,
        R extends AllowLiteralOrExpression<T, any>,
    >(l: L, r: R): BaseExpression<boolean, WidenExpressionComplexity2<L, R>> =>
        new ComparisonExpression<T, BaseExpression<T, any>, BaseExpression<T, any>>("==", toExpression(l), toExpression(r)) as any;

    lessThan<
        L extends BaseExpression<number, any>,
        R extends BaseExpression<number, any>
    >(l: L, r: R): BaseExpression<boolean, WidenComplexity2<ExprC<L>, ExprC<R>>> {
        return new ComparisonExpression<number, L, R>("<", l, r);
    }

    greaterThan<
        L extends BaseExpression<number, any>,
        R extends BaseExpression<number, any>
    >(l: L, r: R): BaseExpression<boolean, WidenComplexity2<ExprC<L>, ExprC<R>>> {
        return new ComparisonExpression<number, L, R>(">", l, r);
    }

    not<C extends ExpressionType>(data: BaseExpression<Serialized<boolean>, C>): BaseExpression<boolean, C>;
    not<C extends ExpressionType>(data: AllowLiteralOrExpression<boolean, C>): BaseExpression<boolean, C>;
    not<C extends ExpressionType>(data: AllowLiteralOrExpression<boolean, C> | BaseExpression<Serialized<boolean>, C>) {
        return fn<boolean, C>("!", isExpression(data) ? data : toExpression(data));
    }

    isEmpty(data: AllowLiteralOrExpression<any, any>): BaseExpression<boolean, "complicatedExpression"> {
        return this.equals(0, expr.length(expr.asString(data)));
    }

    defaultTo<T extends PlainObject>(
        defaultValue: AllowLiteralOrExpression<T, any>,
        value: AllowLiteralOrExpression<T, any>
    ): BaseExpression<T, "complicatedExpression"> {
        return fn<T, any>("sprig.default", toExpression(defaultValue), toExpression(value));
    }

    empty<T extends PlainObject>(): BaseExpression<T> {
        return this.cast(this.literal("")).to<T>();
    }

    add<
        L extends BaseExpression<boolean, CL>,
        R extends BaseExpression<boolean, CR>,
        CL extends ExpressionType = ExprC<L>,
        CR extends ExpressionType = ExprC<R>,
    >(l: L, r: R) {
        return new InfixExpression("+", l, r);
    }

    subtract<
        L extends BaseExpression<boolean, CL>,
        R extends BaseExpression<boolean, CR>,
        CL extends ExpressionType = ExprC<L>,
        CR extends ExpressionType = ExprC<R>,
    >(l: L, r: R) {
        return new InfixExpression("-", l, r);
    }

    and<
        L extends BaseExpression<boolean, CL>,
        R extends BaseExpression<boolean, CR>,
        CL extends ExpressionType = ExprC<L>,
        CR extends ExpressionType = ExprC<R>,
    >(l: L, r: R) {
        return new InfixExpression<boolean, CL, CR>("&&", l, r, typeToken<boolean>());
    }

    or<
        L extends BaseExpression<boolean, CL>,
        R extends BaseExpression<boolean, CR>,
        CL extends ExpressionType = ExprC<L>,
        CR extends ExpressionType = ExprC<R>,
    >(l: L, r: R) {
        return new InfixExpression<boolean, CL, CR>("||", l, r, typeToken<boolean>());
    }

    // String functions
    concat<ES extends readonly BaseExpression<string | number | boolean, any>[]>(...es: ES): BaseExpression<string, "govaluate"> {
        return new ConcatExpression(es);
    }

    concatWith<ES extends readonly BaseExpression<string | number | boolean, any>[]>(sep: string, ...es: ES): BaseExpression<string, "govaluate"> {
        return new ConcatExpression(es, sep);
    }

    split(arr: AllowLiteralOrExpression<string>, delim: AllowLiteralOrExpression<string>) {
        return fn<string[], ExpressionType, "complicatedExpression">("split", toExpression(arr), toExpression(delim));
    }

    // Regex functions
    regexMatch(pattern: AllowLiteralOrExpression<string>, text: AllowLiteralOrExpression<string>) {
        return fn<boolean, ExpressionType, "complicatedExpression">("sprig.regexMatch", toExpression(pattern), toExpression(text));
    }

    regexFind(pattern: AllowLiteralOrExpression<string>, text: AllowLiteralOrExpression<string>) {
        return fn<string, ExpressionType, "complicatedExpression">("sprig.regexFind", toExpression(pattern), toExpression(text));
    }

    regexFindAll(pattern: AllowLiteralOrExpression<string>, text: AllowLiteralOrExpression<string>, count: AllowLiteralOrExpression<number>) {
        return fn<string[], ExpressionType, "complicatedExpression">("sprig.regexFindAll", toExpression(pattern), toExpression(text), toExpression(count));
    }

    regexReplaceAll(pattern: AllowLiteralOrExpression<string>, replacement: AllowLiteralOrExpression<string>, text: AllowLiteralOrExpression<string>) {
        // Sprig's regexReplaceAll Go signature is (regex, src, replacement). When used in Argo expr
        // (expr-lang), arguments are passed positionally matching the Go signature, NOT the Sprig
        // template pipe-style convention (regex, replacement, src). The TS API here keeps the
        // template-style argument order for ergonomics, but emits args in Go/expr order.
        return fn<string, ExpressionType, "complicatedExpression">("sprig.regexReplaceAll", toExpression(pattern), toExpression(text), toExpression(replacement));
    }

    regexSplit(pattern: AllowLiteralOrExpression<string>, text: AllowLiteralOrExpression<string>, count: AllowLiteralOrExpression<number>) {
        return fn<string[], ExpressionType, "complicatedExpression">("sprig.regexSplit", toExpression(pattern), toExpression(text), toExpression(count));
    }

    fillTemplate<T extends string>(
        template: T,
        replacements: TemplateReplacements<T>
    ): BaseExpression<string, "complicatedExpression"> {
        const normalizedReplacements: NormalizedReplacements<T> = {} as any;

        for (const [key, value] of Object.entries(replacements)) {
            const typedValue = value as AllowLiteralOrExpression<string>;
            normalizedReplacements[key as keyof NormalizedReplacements<T>] =
                typeof typedValue === 'string' ? this.literal(typedValue) : typedValue;
        }

        return new TemplateReplacementExpression(template, normalizedReplacements);
    }

    toLowerCase(data: AllowLiteralOrExpression<string, any>) {
        return fn<string>("lower", toExpression(data));
    }

    toUpperCase(data: AllowLiteralOrExpression<string, any>) {
        return fn<string>("upper", toExpression(data));
    }

    join(data: BaseExpression<string[], any>) {
        return fn<string>("join", data);
    }

    toArray<ES extends readonly unknown[]>(
        ...items: ES
    ): BaseExpression<
        ElemOfNormalized<ES>[],
        ComplexityOfNormalized<ES>
    > {
        const normalized = items.map((it) =>
            isExpression(it) ? it : new LiteralExpression(it as NonRecordLiteral)
        ) as NormalizeTuple<ES>;

        type N = Extract<typeof normalized, readonly BaseExpression<any, any>[]>;

        return new ArrayMakeExpression<N>(normalized as unknown as N) as BaseExpression<
            ElemOfNormalized<ES>[],
            ComplexityOfNormalized<ES>
        >;
    }

    // Record Handling

    hasKey<
        T extends Record<string, PlainObject> | MissingField,
        // union of keys across all record members (excluding MissingField)
        const K extends Extract<KeysOfUnion<Exclude<T, MissingField>>, string>
    >(
        obj: BaseExpression<T, any>,
        key: K
    ): BaseExpression<boolean, "complicatedExpression"> {
        return new InfixExpression<boolean, ExprC<typeof obj>, "govaluate">(
            "in",
            new LiteralExpression(key),
            obj,
            typeToken<boolean>()
        ) as any;
    }

    keys<T extends Record<string, any>>(obj: BaseExpression<T>) {
        return fn<string[], ExpressionType, "complicatedExpression">("keys", obj);
    }

    // A "loose" version: works with unions, never collapses to `never`
    getLoose<
        E extends BaseExpression<Record<string, any>, any>,
        T  extends Record<string, any> = ResultOf<E>,
        const K extends Extract<KeysOfUnion<NonMissing<T>>, string> =
            Extract<KeysOfUnion<NonMissing<T>>, string>,
        TK extends Record<string, any> = MembersWithKey<NonMissing<T>, K>
    >(
        recordExpr: NoAny<E>,
        key: K
    ): BaseExpression<
        DeepStripUndefined<SegmentsValueStrict<TK, readonly [K]>>,
        "complicatedExpression"
    > {
        // Render as EXPR[KEY], same as your `get` node:
        return new RecordGetExpression<
            BaseExpression<TK, ExprC<E>>,
            TK,
            K
        >(recordExpr as unknown as BaseExpression<TK, ExprC<E>>, key) as any;
    }

    get<
        E extends BaseExpression<PlainRecord, any>,
        T extends PlainRecord = ResultOfExpr<E>,
        const K extends Extract<keyof NonMissing<T>, string> = Extract<keyof NonMissing<T>, string>
    >(
        // NoAny<E> makes this parameter become `never` if ResultOf<E> is `any`
        recordExpr: NoAny<E>,
        key: K
    ): BaseExpression<SegmentsValueStrict<T, readonly [K]>, "complicatedExpression"> {
        return new RecordGetExpression<E, T, K>(recordExpr, key);
    }

    /**
     * sprig.dig — safely look up nested fields by key segments.
     * If a default is provided, it's returned when any segment is missing.
     *
     * Example:
     *   expr.dig(userExpr, ["profile", "email"], "N/A")
     */
    dig<
        T extends Record<string, PlainObject>,
        D extends Record<string, any> = UnwrapSerialize<NonMissing<T>>,
        const S extends DictKeySegmentsCore<D> = DictKeySegmentsCore<D>,
        DefaultT extends PlainObject = DigValue<T, S>
    >(
        sourceDict: AllowLiteralOrExpression<T, any>,
        segs: S,
        defaultValue: AllowLiteralOrExpression<DefaultT>
    ): BaseExpression<DigValue<T, S> | DeepWiden<DefaultT>, "complicatedExpression"> {
        const source = toExpression(sourceDict);

        const keyExprs = (segs as readonly string[]).map(seg =>
            widenComplexity(this.literal(seg))
        ) as readonly BaseExpression<string, "complicatedExpression">[];

        const argsComp: readonly BaseExpression<any, "complicatedExpression">[] = [
            ...keyExprs,
            widenComplexity(toExpression(defaultValue)),
            widenComplexity(source)
        ];

        return new FunctionExpression<
            DigValue<T, S> | DeepWiden<DefaultT>, any, "complicatedExpression", "complicatedExpression"
        >("sprig.dig", argsComp);
    }

    jsonPathStrict<
        T extends Record<string, any>,
        K extends Extract<keyof NonMissing<T>, string>
    >(
        source: BaseExpression<Serialized<T>, any>,
        key: K
    ): BaseExpression<SegmentsValueStrict<T, readonly [K]>, "complicatedExpression"> & JsonPathExpressionBrand;
    jsonPathStrict<
        T extends Record<string, any>,
        S extends KeySegments<T>
    >(
        source: BaseExpression<Serialized<T>, any>,
        ...segs: S
    ): BaseExpression<SegmentsValueStrict<T, S>, "complicatedExpression"> & JsonPathExpressionBrand;
    jsonPathStrict<
        T extends Serialized<Record<string, any>>,
        K extends Extract<KeysOfUnion<UnwrapSerialized<T>>, string>
    >(
        source: BaseExpression<T, any>,
        key: K
    ): BaseExpression<SegmentsValueStrict<UnwrapSerialized<T>, readonly [K]>, "complicatedExpression"> & JsonPathExpressionBrand;
    jsonPathStrict(
        source: BaseExpression<Serialized<any>, any>,
        ...segs: readonly unknown[]
    ): BaseExpression<any, "complicatedExpression"> & JsonPathExpressionBrand {
        const path = _segmentsToPath(segs);
        return new RecordFieldSelectExpression(source, path) as any;
    }

    /**
     * Like jsonPathStrict, but returns a Serialized result. Use this when extracting
     * nested object fields from a serialized record, where the field value is itself
     * a serialized string at runtime.
     */
    jsonPathStrictSerialized<
        T extends Record<string, any>,
        K extends Extract<keyof NonMissing<T>, string>
    >(
        source: BaseExpression<Serialized<T>, any>,
        key: K
    ): BaseExpression<Serialized<SegmentsValueStrict<T, readonly [K]>>, "complicatedExpression"> & JsonPathExpressionBrand {
        return this.jsonPathStrict(source, key) as any;
    }

    omit<
        E extends BaseExpression<PlainRecord, any>,
        T extends PlainRecord = ResultOfExpr<E>,
        const Keys extends readonly (Extract<keyof NonMissing<T>, string>)[] = readonly (Extract<keyof NonMissing<T>, string>)[]
    >(
        recordExpr: NoAny<E>,
        ...keys: Keys
    ): BaseExpression<Extract<DeepStripUndefined<Omit<NonMissing<T>, Keys[number]>>, PlainObject>, "complicatedExpression"> {
        const keyExprs = keys.map(k =>
            widenComplexity(this.literal(k))
        ) as readonly BaseExpression<string, "complicatedExpression">[];

        const args: readonly BaseExpression<any, "complicatedExpression">[] = [
            widenComplexity(recordExpr),
            ...keyExprs
        ];

        return new FunctionExpression<
            Extract<DeepStripUndefined<Omit<NonMissing<T>, Keys[number]>>, PlainObject>,
            any,
            "complicatedExpression",
            "complicatedExpression"
        >("sprig.omit", args);
    }

    deserializeRecord<R extends PlainObject, CIn extends ExpressionType>(
        data: BaseExpression<Serialized<R>, CIn> & { readonly __jsonPathExpressionBrand?: never }
    ): BaseExpression<R, "complicatedExpression">;
    deserializeRecord<T extends Serialized<PlainObject>, CIn extends ExpressionType>(
        data: BaseExpression<T, CIn> & { readonly __jsonPathExpressionBrand?: never }
    ): BaseExpression<UnwrapSerialized<T>, "complicatedExpression">;
    deserializeRecord<R extends PlainObject, CIn extends ExpressionType>(
        data: BaseExpression<Serialized<R>, CIn>
    ) {
        return fn<R, CIn, "complicatedExpression">("fromJSON", data);
    }


    serialize<R extends PlainObject, CIn extends ExpressionType>(
        data: BaseExpression<RejectWithParamHybridForSerialize<R>,CIn>
    ): ToJsonExpression<SerializedBoundaryResult<R>, "complicatedExpression"> {
        const toJson = fn<SerializedBoundaryResult<R>,CIn,"complicatedExpression">("toJSON", data);
        return toJson as unknown as ToJsonExpression<SerializedBoundaryResult<R>, "complicatedExpression">;
    }

    toString<
        R extends PlainObject,
        CIn extends ExpressionType
    >(data: AllowLiteralOrExpression<R,CIn>) {
        return fn<string,CIn,"complicatedExpression">("string", toExpression(data));
    }

    stringToRecord<
        R extends PlainObject,
        CIn extends ExpressionType
    >(capture: TypeToken<R>, data: AllowLiteralOrExpression<string,CIn>) {
        return fn<R,CIn,"complicatedExpression">("fromJSON", toExpression(data));
    }

    recordToString<T extends AggregateType, CIn extends ExpressionType>(
        data: AllowLiteralOrExpression<T, CIn>
    ): BaseExpression<string, "complicatedExpression">
        & BaseExpression<Serialized<T>, "complicatedExpression">
        & ToJsonExpression<Serialized<T>, "complicatedExpression"> {
        return fn<Serialized<T>,CIn,"complicatedExpression">("toJSON", toExpression(data)) as any;
    }

    makeDict<R extends Record<string, BaseExpression<PlainObject, any> | NonRecordLiteral>>(
        entries: R
    ): BaseExpression<
        { [K in keyof R]: ResultOf<NormalizeValue<R[K]>> },
        ComplexityOfRecord<NormalizeRecord<R>>
    > {
        const normalized = Object.fromEntries(
            Object.entries(entries).map(([k, v]) => {
                const e = isExpression(v) ? v : new LiteralExpression(v as NonRecordLiteral);
                return [k, e];
            })
        ) as NormalizeRecord<R>;

        return new DictMakeExpression(normalized) as BaseExpression<
            { [K in keyof R]: ResultOf<NormalizeValue<R[K]>> },
            ComplexityOfRecord<NormalizeRecord<R>>
        >;
    }

    mergeDicts<
        L extends BaseExpression<Record<string, any>, any>,
        R extends BaseExpression<Record<string, any>, any>
    >(
        left: L,
        right: R
    ): BaseExpression<MergeTwo<ResultOf<L>, ResultOf<R>>, "complicatedExpression"> {
        return new FunctionExpression<
            MergeTwo<ResultOf<L>, ResultOf<R>>,
            any,
            "complicatedExpression",
            "complicatedExpression",
            readonly [L, R]
        >("sprig.merge", [left, right] as const);
    }

    withoutKey<T extends PlainRecord>(array: BaseExpression<T[]>, key: Extract<keyof T, string>) {
        return new ArrayWithoutKeyExpression(array, key);
    }

    // Array operations
    asInt(value: BaseExpression<number | string>): BaseExpression<number, "complicatedExpression"> {
        return fn<number, ExpressionType, "complicatedExpression">("asInt", value);
    }

    index<
        A extends BaseExpression<any[], any>,
        I extends BaseExpression<number, any>
    >(
        arr: A,
        i: I
    ): BaseExpression<ElemFromArrayExpr<A>, WidenComplexity2<ExprC<A>, ExprC<I>>> {
        return new ArrayIndexExpression(arr, i);
    }

    length<T extends PlainObject>(arr: BaseExpression<T[]|string>) {
        return fn<number, ExpressionType, "complicatedExpression">("len", arr);
    }

    last<T extends PlainObject>(arr: BaseExpression<T[]>) {
        return fn<T, ExpressionType, "complicatedExpression">("last", arr);
    }

    concatArrays<T extends any[]>(
        ...arrays: BaseExpression<T, any>[]
    ): BaseExpression<T, "complicatedExpression"> {
        return fn<T, ExpressionType, "complicatedExpression">("sprig.concat", ...arrays);
    }

    templateValue(value: unknown): BaseExpression<any, "complicatedExpression"> {
        return templateValueToExpression(value);
    }

    // Parameter functions
    /** Argo parameters are strings; safely default an output when its step or task was skipped. */
    optionalOutput<T extends string>(
        output: FromParameterExpression<T, StepOutputSource | TaskOutputSource>,
        defaultValue: AllowLiteralOrExpression<NoInfer<T>>
    ): TemplateExpression<T> {
        const source: StepOutputSource | TaskOutputSource = output.source;
        const [scope, name] = source?.kind === "steps_output"
            ? ["steps", source.stepName] as const
            : ["tasks", source?.taskName] as const;
        const args: readonly BaseExpression<any, "complicatedExpression">[] = [
            ...[name, "outputs", "parameters", source?.parameterName].map(seg => widenComplexity(this.literal(seg))),
            widenComplexity(toExpression(defaultValue)),
            widenComplexity(this.scopeRoot(scope))
        ];
        return new FunctionExpression<T, any, "complicatedExpression", "complicatedExpression">("sprig.dig", args);
    }

    taskData<T extends PlainObject>(
        taskType: TaskType,
        taskName: string,
        key: string
    ): SimpleExpression<T> {
        return new TaskDataExpression<T>(taskType, taskName, key);
    }

    scopeRoot<T extends Record<string, any> = Record<string, any>>(name: ScopeRootName): SimpleExpression<T> {
        return new ScopeRootExpression<T>(name);
    }

    getWorkflowValue(value: WORKFLOW_VALUES) {
        return new WorkflowValueExpression(value);
    }

    // Utility functions
    fromBase64<CIn extends ExpressionType>(data: AllowLiteralOrExpression<string,CIn>) {
        return fn<string,CIn>("fromBase64", toExpression(data));
    }

    toBase64<CIn extends ExpressionType>(data: AllowLiteralOrExpression<string,CIn>) {
        return fn<string,CIn>("toBase64", toExpression(data));
    }

    toBase64YamlSafe<CIn extends ExpressionType>(
        data: AllowLiteralOrExpression<string,CIn>
    ): BaseExpression<YamlPlainSafeString, CIn> {
        return new YamlPlainSafeStringExpression(this.toBase64(data));
    }

    /** Emits a dynamic string as JSON so Argo substitution remains valid YAML. */
    yamlSafeString(
        value: AllowLiteralOrExpression<string, any>
    ): BaseExpression<string, "complicatedExpression"> {
        const jsonEscaped = fn<string, "complicatedExpression", "complicatedExpression">(
            "toJSON",
            toExpression(value)
        ) as unknown as ToJsonExpression<string, "complicatedExpression">;
        return new UnquotedTypeWrapper<string>(jsonEscaped, "yaml-safe-json");
    }
}

export const expr = new ExprBuilder();

export default expr;


// This function and the next tie into the renderer
function expressionValueProxy<T extends PlainObject>(value: BaseExpression<T>): T {
    return value as never;
}

export function makeDirectTypeProxy(value: BaseExpression<Serialized<number>>): number;
export function makeDirectTypeProxy(value: BaseExpression<Serialized<boolean>>): boolean;
export function makeDirectTypeProxy<T extends AggregateType>(value: BaseExpression<Serialized<T>>): T;
export function makeDirectTypeProxy<T extends Exclude<NonSerializedPlainObject, string>>(value: BaseExpression<T>): T;
export function makeDirectTypeProxy<T extends (Exclude<NonSerializedPlainObject, string>|Serialized<Exclude<NonSerializedPlainObject, string>>)>(value: BaseExpression<T>) {
    if (isToJsonExpression(value)) {
        return expressionValueProxy(new UnquotedTypeWrapper<T>(value, "yaml-safe-json"));
    }
    return expressionValueProxy(new UnquotedTypeWrapper<T>(value));
}

// This function and the next tie into the renderer
export function makeStringTypeProxy<T extends string>(value: AllowLiteralOrExpression<T>): T {
    return isExpression(value) ? expressionValueProxy(value) : value;
}
