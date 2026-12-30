#!/usr/bin/env python3
"""
Agentic Mesh — Evaluation and Benchmark Script
Validates training/eval.jsonl targets or evaluates live Ollama plans against them.
Offline mode checks only the reference dataset; it does not call a model.
Computes:
  - Raw JSON Parse Validity % and recovered JSON %
  - Basic Schema Compliance %
  - Exact Reference Plan Match % in live mode
"""

import argparse
import json
import math
import os
import sys
import urllib.request
import urllib.error

ALLOWED_OPERATIONS = {"INSERT", "UPDATE", "DELETE"}
ALLOWED_TABLES = {"categories", "items", "suppliers", "item_suppliers"}

SCHEMA_RULES = {
    "categories": {"required": ["name"], "uniques": ["name"]},
    "items": {"required": ["category_id", "name", "price", "sku"], "uniques": ["sku"]},
    "suppliers": {"required": ["name"], "uniques": ["name"]},
    "item_suppliers": {"required": ["item_id", "supplier_id"], "uniques": []}
}


def parse_args():
    parser = argparse.ArgumentParser(description="Evaluate Agentic Mesh model plans")
    parser.add_argument("--eval_file", type=str, default="training/eval.jsonl", help="Evaluation jsonl path")
    parser.add_argument("--ollama_url", type=str, default="http://localhost:11434", help="Ollama API base URL")
    parser.add_argument("--model", type=str, default="gemma4:e2b", help="Model name in Ollama")
    parser.add_argument("--temperature", type=float, default=0.2, help="Sampling temperature for live evaluation")
    parser.add_argument("--offline", action="store_true", help="Validate targets in eval_file without calling Ollama")
    args = parser.parse_args()
    if not math.isfinite(args.temperature) or args.temperature < 0:
        parser.error("--temperature must be a finite, nonnegative number")
    return args


def call_ollama(prompt, base_url, model, temperature):
    url = f"{base_url}/api/chat"
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        "options": {"temperature": temperature}
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            res = json.loads(response.read().decode("utf-8"))
            return res.get("message", {}).get("content", "")
    except Exception as e:
        print(f"Error connecting to Ollama: {e}")
        return None


def validate_operations(ops):
    """
    Validates the generated plan according to Agentic Mesh schema validator rules.
    """
    if not isinstance(ops, list) or len(ops) == 0:
        return False, ["Plan must be a non-empty list of operations"]

    errors = []
    for idx, op in enumerate(ops):
        if not isinstance(op, dict):
            errors.append(f"Op {idx}: not a dict")
            continue

        operation = str(op.get("operation", "")).upper()
        table = str(op.get("table", "")).lower()
        data = op.get("data", None)

        if operation not in ALLOWED_OPERATIONS:
            errors.append(f"Op {idx}: operation '{operation}' not in {ALLOWED_OPERATIONS}")
        if table not in ALLOWED_TABLES:
            errors.append(f"Op {idx}: table '{table}' not in {ALLOWED_TABLES}")
        if not isinstance(data, dict):
            errors.append(f"Op {idx}: data is not a dict")
            continue

        rules = SCHEMA_RULES.get(table, {})
        if operation == "INSERT":
            for req in rules.get("required", []):
                if req not in data or data[req] is None:
                    errors.append(f"Op {idx}: missing required field '{req}' for {table}")

    return len(errors) == 0, errors


def canonicalize_plan(plan):
    """Normalize JSON formatting and equivalent integer-valued numbers for comparison."""
    def normalize(value):
        if isinstance(value, float) and value.is_integer():
            return int(value)
        if isinstance(value, dict):
            return {key: normalize(item) for key, item in value.items()}
        if isinstance(value, list):
            return [normalize(item) for item in value]
        return value

    return json.dumps(normalize(plan), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def validate_example(example, live):
    """Check the chat format before evaluation makes any model requests."""
    if not isinstance(example, dict) or not isinstance(example.get("messages"), list):
        raise ValueError("expected an object with a messages array")
    messages = example["messages"]
    if len(messages) != 2:
        raise ValueError("expected one user message and one assistant message")
    for message, role in zip(messages, ("user", "assistant")):
        if not isinstance(message, dict) or message.get("role") != role:
            raise ValueError(f"expected a {role} message")
        if not isinstance(message.get("content"), str) or not message["content"].strip():
            raise ValueError(f"{role} content must be a nonempty string")
    if live:
        try:
            json.loads(messages[1]["content"])
        except json.JSONDecodeError as err:
            raise ValueError("assistant content must be valid JSON for live comparison") from err


if sys.stdout.encoding != 'utf-8':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass


def main():
    args = parse_args()
    print("================================================================")
    print("       AGENTIC MESH - MODEL EVALUATION & BENCHMARK              ")
    print("================================================================")
    print(f"Eval File:     {args.eval_file}")
    print(f"Mode:          {'Offline Target Validation' if args.offline else f'Live Ollama ({args.model})'}")
    if not args.offline:
        print(f"Temperature:   {args.temperature}")
    print("================================================================\n")

    if not os.path.exists(args.eval_file):
        print(f"Error: {args.eval_file} not found.")
        sys.exit(1)

    lines = []
    try:
        with open(args.eval_file, "r", encoding="utf-8") as f:
            for line_number, line in enumerate(f, start=1):
                if not line.strip():
                    continue
                try:
                    example = json.loads(line)
                    validate_example(example, live=not args.offline)
                    lines.append(example)
                except json.JSONDecodeError as err:
                    print(f"Error: invalid JSON in {args.eval_file} at line {line_number}: {err.msg} (column {err.colno}).")
                    sys.exit(1)
                except ValueError as err:
                    print(f"Error: invalid example in {args.eval_file} at line {line_number}: {err}.")
                    sys.exit(1)
    except OSError as err:
        print(f"Error: could not read {args.eval_file}: {err}")
        sys.exit(1)

    if not lines:
        print(f"Error: {args.eval_file} contains no evaluation examples.")
        sys.exit(1)

    total = len(lines)
    json_valid_count = 0
    recovered_json_count = 0
    schema_valid_count = 0
    reference_match_count = 0
    model_call_failures = 0

    for i, item in enumerate(lines, 1):
        user_prompt = item["messages"][0]["content"]
        target_output = item["messages"][1]["content"]

        print(f"[{i}/{total}] Testing: \"{user_prompt}\"")

        if args.offline:
            output_text = target_output
        else:
            output_text = call_ollama(user_prompt, args.ollama_url, args.model, args.temperature)
            if output_text is None:
                model_call_failures += 1
                print("   [FAIL] Model call failed")
                continue

        # Check JSON parse validity
        parsed = None
        recovered = False
        try:
            parsed = json.loads(output_text)
            json_valid = True
        except Exception:
            # Try to extract from markdown blocks
            import re
            m = re.search(r"\[\s*\{.*\}\s*\]", output_text, re.DOTALL)
            if m:
                try:
                    parsed = json.loads(m.group(0))
                    json_valid = True
                    recovered = True
                except Exception:
                    json_valid = False
            else:
                json_valid = False

        if json_valid:
            if recovered:
                recovered_json_count += 1
                print("   [WARN] Extracted JSON from surrounding text")
            else:
                json_valid_count += 1
            schema_ok, errs = validate_operations(parsed)
            if schema_ok:
                schema_valid_count += 1
                print("   [PASS] Schema Compliant")
            else:
                print(f"   [FAIL] Schema Violations: {'; '.join(errs)}")

            if not args.offline:
                expected_plan = json.loads(target_output)
                if canonicalize_plan(parsed) == canonicalize_plan(expected_plan):
                    reference_match_count += 1
                    print("   [PASS] Matches reference plan")
                else:
                    print("   [FAIL] Plan differs from reference")
        else:
            print("   [FAIL] Invalid JSON Syntax")

    print("\n================================================================")
    print("                    EVALUATION SCORECARD                        ")
    print("================================================================")
    print(f"Total Test Cases:       {total}")
    print(f"Raw JSON Syntax:        {json_valid_count}/{total} ({json_valid_count/total*100:.1f}%)")
    print(f"Recovered JSON:         {recovered_json_count}/{total} ({recovered_json_count/total*100:.1f}%)")
    print(f"Schema Compliant Plans: {schema_valid_count}/{total} ({schema_valid_count/total*100:.1f}%)")
    if args.offline:
        print("Reference Plan Match:   N/A (offline mode validates target data only)")
    else:
        print(f"Reference Plan Match:   {reference_match_count}/{total} ({reference_match_count/total*100:.1f}%)")
        print(f"Model Call Failures:    {model_call_failures}/{total}")
    print("================================================================\n")
    return 1 if model_call_failures else 0


if __name__ == "__main__":
    sys.exit(main())
