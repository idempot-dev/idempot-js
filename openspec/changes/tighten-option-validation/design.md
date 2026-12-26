# Design

## Context

See `proposal.md` for the motivation. These facts shape the approach:

- `KNOWN_OPTIONS` in `validation.js` comes from the keys of `DEFAULT_OPTIONS`. `DEFAULT_OPTIONS.resilience` contains each resilience option.
- `createRequestFlow` fills in the top-level defaults before the validation. `withResilience` fills in the resilience defaults after it, and ignores unknown keys.
- In a probe with 200 seeds of 1000 runs, `fc.integer()` never generated 100, 101, 255, 256, 31536000000 or 31536000001.
- Issue #199 was an intermittent failure of the current property for valid options.

## Goals / Non-Goals

**Goals:**

- Each limit has a test on both sides in every run.
- Each rejection test asserts the exact message.
- A new option needs one new entry in the test table.

**Non-Goals:**

- Validation in `withResilience`. It is public and does not validate its options today.
- Rejection of a `Map`, a `Date` or a symbol key.
- The order of errors when more than one option is invalid.

## Decisions

### 1. One check for unknown names

One function in `validation.js` rejects unknown names for both levels. It takes the object, the known names and a prefix for the message. The known names for `resilience` are the keys of `DEFAULT_OPTIONS.resilience`, so a new resilience option needs no second list. The check runs before the checks of the values, as it does at the top level.

Alternative: a second loop in `validateResilienceOptions`. It repeats the rule and its message.

### 2. One lower bound for both key lengths

`LOWEST_MIN_KEY_LENGTH` becomes `LOWEST_KEY_LENGTH` and applies to both options, as `HIGHEST_KEY_LENGTH` does. The message for `minKeyLength` stays the same.

Alternative: compare `maxKeyLength` with the default of `minKeyLength` when `minKeyLength` is absent. The error then names an option that the user did not set.

### 3. A table of options drives the property tests

Each entry in the table has the path of an option, a generator of valid values, and a list of faults. A fault is a generator of invalid values and the exact message that they cause. The properties are:

1. A valid configuration is accepted.
2. A valid configuration with one fault causes the message of that fault.
3. A valid configuration with one unknown name causes the error for that name.
4. If both key lengths are from 21 to 255, a `maxKeyLength` below `minKeyLength` causes the error for the pair.
5. Options that are not an object cause the error for the options.

The expected result comes from how the test made the input. The tests do not calculate it with a copy of the rules.

Property 2 runs as one subtest for each fault. The name of the subtest then gives the option and the fault, and each fault gets all its runs. With one property that selects a fault at random, the number of runs for each fault is not fixed.

Alternative: correct the 34 current properties one at a time. Each option then still has its own copy of the test code, and no test combines options.

### 4. Generators give limits a high weight

A generator for a range selects a limit or a value from the full range with equal weight. Thus 100 runs reach each limit in practice. The generator for a value outside a range does the same with the nearest invalid value.

The generator for a valid configuration makes the two key lengths as a pair, so that it does not discard invalid pairs. The generator for `excludeFields` leaves out `"$."`, which is the only invalid string. It includes `null` and `undefined`, which are valid entries.

The faults for a wrong type or a wrong entry leave out `null` and `undefined`. As the value of an option, `undefined` is valid and `null` has its own message.

The tests add an unknown name with a computed key (`{ [name]: value }`). An assignment to `__proto__`, which `fc.string()` can generate, adds no key.

### 5. The first commit pins the gaps

The new tests go in before the fixes and pass on the current code. In that commit, `maxKeyLength` has no lower limit in the table, and a property asserts that an unknown `resilience` key is accepted. An example pins the error for the pair when `minKeyLength` is 21 and `maxKeyLength` is 20, because middleware users get that message today. Each fix changes the expectation that it affects, so the diff of the tests shows the change in behavior.

## Risks / Trade-offs

- [An application with an unknown `resilience` key fails at startup after a patch update] → The error gives the name of the key. The commit subject, which the release notes show, says that unknown options are now rejected. The configuration guide says the same.
- [A property test fails intermittently, as in issue #199] → Valid and invalid values come from separate generators with no overlap. Tasks 1.4 and 4.1 run the file with many seeds, before and after the fixes.
- [The table has the same mistake as the validator] → The table gives limits and messages as literal values and does not import them from the source.
