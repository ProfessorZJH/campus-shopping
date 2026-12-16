"""过渡兼容薄导出层（Wave 3 Neuro-Symbolic v2）：确定性符号求解与终审对账已收敛至 symbolic_verifier.py，零猜类目正则表。"""
from .intent_parser import PurchaseConstraintModel  # noqa: F401
from .symbolic_verifier import (  # noqa: F401
    SolveResult, offer_category_code, offer_category_key, reconcile_recommendations,
    solve_bundle_branch_and_bound, solve_canvas_add, solve_ranked_candidates,
    solve_targeted_swap, verify_offer_attributes,
)
