"""过渡兼容薄导出层（Wave 3 Neuro-Symbolic v2）：所有意图与槽位能力已迁移至 intent_parser.py，零冗余词表。"""
from .intent_parser import (  # noqa: F401
    BUDGET_KEEP, COMBO_INTENT, CURRENCY, DIGITS, FOLLOWUP, MAX_HISTORY_SCAN,
    MAX_HISTORY_TURN_CHARS, MAX_HISTORY_TURNS, MAX_QUESTION_CHARS, NEGATIVE,
    NUMBER, QUANTITY_PATTERN, QUANTITY_UNIT, SIMPLE, UNCERTAIN,
    ConversationSlotState, SpecConstraints, _strip_excluded_swap_targets,
    budget_intent, budget_range_intent, chinese_integer, extract_canvas_add_clause,
    extract_combo_clauses, offer_values, parse_purchase_constraints, quantity_intent,
    resolve_prior_swap, resolve_ui_canvas_state, sanitize_history, sanitize_user_text,
    spec_constraints, track_slots,
)
