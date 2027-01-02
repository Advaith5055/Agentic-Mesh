# Agentic Mesh — AI Fine-Tuning & Model Guidance (Gemma / QLoRA)

This directory contains the complete pipeline for fine-tuning compact local language models (such as **Google Gemma 3 1B**, **Gemma 2B**, or **Gemma 4 E2B**) using **4-bit QLoRA** to function as safe, deterministic operation planners for the Agentic Mesh distributed database.

---

## 1. Overview & Architectural Role

In Agentic Mesh, AI models **never** receive raw SQL execution privileges or shell access. Instead, they act as semantic planners that translate natural language requests into structured tool operations:

```
[ User Request ]
       │
       ▼
[ Local LLM (Gemma) ] ── (Low Temp = 0.2)
       │
       ▼
[ Structured JSON Plan ]
[ { "operation": "INSERT", "table": "items", "data": { ... } } ]
       │
       ▼
[ JavaScript Schema Validator & Allowlists (<1ms) ]
       │
       ├── INVALID  ──► Rollback / Reject with detailed error
       │
       ▼ VALID
[ Safe Atomic SQLite Transaction (Write + _mesh_log) ]
       │
       ▼
[ GossipSub Mesh Broadcast to P2P Peers ]
```

Fine-tuning ensures the model:
1. Emits **strict JSON arrays** without conversational filler or Markdown fences.
2. Only targets allowed tables: `categories`, `items`, `suppliers`, `item_suppliers`.
3. Only uses supported operations: `INSERT`, `UPDATE`, `DELETE`.
4. Accurately maps entity names to primary/foreign key integer IDs.
5. Respects 3NF normalization rules and table schemas.

---

## 2. Directory Contents

- **`train.jsonl`**: 32 diverse, 3NF-compliant training examples covering single and multi-step inserts, updates, deletes, and junction table associations.
- **`eval.jsonl`**: 12 held-out evaluation examples for validation and benchmarking.
- **`train_qlora.py`**: Production-ready PyTorch / Hugging Face QLoRA fine-tuning script with 4-bit NF4 quantization and PEFT.
- **`evaluate.py`**: Automated scorecard for JSON validity, basic schema compliance, and live reference-plan matches.
- **`Modelfile`**: Ready-to-use Ollama configuration file with system prompts, deterministic sampling parameters, and stop tokens.

Before training, the script checks that case- and whitespace-normalized user prompts do not appear in both `train.jsonl` and `eval.jsonl`. Keep each repeated prompt in one split so evaluation examples remain held out.

---

## 3. Environment Setup

To run fine-tuning on a machine with a CUDA-enabled GPU (minimum 6GB VRAM recommended):

```bash
pip install torch transformers peft trl datasets bitsandbytes accelerate
```

The script enables 4-bit quantization when CUDA is available. Without CUDA it loads the model at default precision, which can require substantially more memory.

---

## 4. Fine-Tuning with QLoRA

Execute `train_qlora.py` with custom hyperparameters or defaults:

```bash
python training/train_qlora.py \
  --model_id google/gemma-3-1b-it \
  --train_file training/train.jsonl \
  --eval_file training/eval.jsonl \
  --output_dir training/output_adapter \
  --epochs 3 \
  --batch_size 2 \
  --grad_accum 4 \
  --lr 2e-4 \
  --lora_r 16 \
  --lora_alpha 32
```

The `--epochs` option accepts fractional values. For example, `--epochs 0.5` requests roughly half a pass through the training dataset for a shorter run.

The `--seed` option sets the random seed for initialization and training (default `42`). Use the same seed when comparing runs. Hardware and library differences can still affect reproducibility.

If the `--eval_file` path does not exist, training continues without evaluation and prints a warning. Check the path if you expected evaluation metrics during training.

### Key Hyperparameters:
- **Quantization**: 4-bit NormalFloat4 (NF4) with double quantization.
- **LoRA Targets**: `q_proj`, `k_proj`, `v_proj`, `o_proj`, `gate_proj`, `up_proj`, `down_proj`.
- **Rank & Alpha**: $r=16, \alpha=32$ for optimal parameter efficiency without losing instruction comprehension.
- **Temperature for Inference**: $0.2$ to minimize hallucination in JSON structure.

---

## 5. Benchmarking & Evaluation

Run `evaluate.py` to validate the held-out examples and compare live model plans with their references:

### Offline Target Validation
```bash
python training/evaluate.py --offline
```
This checks the reference plans in `eval.jsonl` without calling a model. It is a dataset sanity check, not a model accuracy score.

Each JSONL line must contain a `messages` array with one user message followed by one assistant message. Both need nonempty string content. Live evaluation also requires the assistant content to be valid JSON before any model calls begin.

### Live Evaluation against Local Ollama:
```bash
python training/evaluate.py --ollama_url http://localhost:11434 --model agentic-mesh-planner
```

Use `--temperature 0` to request less random outputs when comparing model plans. The default is `0.2`. The scorecard run header displays the selected temperature.

The script produces a comprehensive scorecard:
- **Raw JSON Syntax %**: Measures outputs that parse directly as JSON.
- **Recovered JSON %**: Measures outputs where a JSON array was extracted from surrounding text. Schema and reference checks also use recovered plans.
- **Schema Compliant Plans %**: Verifies operations and tables are allowed and required insert fields are present.
- **Reference Plan Match %**: In live mode, checks whether the model produced the expected operations and values. JSON object key order, whitespace, and equivalent numbers such as `75` and `75.00` do not affect the match. Operation order still matters.
- **Model Call Failures**: Counts failed Ollama requests. Live evaluation exits with a nonzero status if any request fails, so scripts can detect an incomplete run.

---

## 6. Exporting to Ollama

After fine-tuning, merge the LoRA weights or export GGUF via `llama.cpp`:

1. Merge adapter into base weights:
```python
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

base = AutoModelForCausalLM.from_pretrained("google/gemma-3-1b-it")
model = PeftModel.from_pretrained(base, "training/output_adapter")
merged = model.merge_and_unload()
merged.save_pretrained("training/merged_model")
```

2. Convert to GGUF using `llama.cpp`:
```bash
python llama.cpp/convert_hf_to_gguf.py training/merged_model --outtype q4_k_m --outfile training/agentic-mesh.gguf
```

3. Create the Ollama model:
Update `training/Modelfile` to point to `FROM ./agentic-mesh.gguf`, then:
```bash
ollama create agentic-mesh-planner -f training/Modelfile
```

4. Configure Agentic Mesh node:
```bash
export OLLAMA_MODEL="agentic-mesh-planner"
npm start
```
