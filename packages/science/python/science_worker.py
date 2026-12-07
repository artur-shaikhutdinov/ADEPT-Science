"""Isolated ADEPT Science worker: SymPy CAS, Pint SI dimensional analysis, SciPy ODE solver.

Reads one JSON request object from stdin and prints one strict JSON response (allow_nan=False) to stdout.
"""
import ast
import json
import math
import sys

import numpy as np
import pint
import scipy
from scipy.integrate import solve_ivp
import sympy as sp

ureg = pint.UnitRegistry()

SAFE_FUNCS = {
    "sin": sp.sin,
    "cos": sp.cos,
    "tan": sp.tan,
    "asin": sp.asin,
    "acos": sp.acos,
    "atan": sp.atan,
    "sinh": sp.sinh,
    "cosh": sp.cosh,
    "tanh": sp.tanh,
    "exp": sp.exp,
    "log": sp.log,
    "ln": sp.log,
    "sqrt": sp.sqrt,
    "Abs": sp.Abs,
    "abs": sp.Abs,
    "Rational": sp.Rational,
    "factorial": sp.factorial,
}

SAFE_CONSTS = {
    "pi": sp.pi,
    "E": sp.E,
    "I": sp.I,
    "oo": sp.oo,
}

ALLOWED_ASSUMPTIONS = {
    "real": {"real": True},
    "positive": {"positive": True},
    "nonnegative": {"nonnegative": True},
    "integer": {"integer": True},
    "complex": {"complex": True},
}


def safe_parse_sympy(expr_str: str, sym_map: dict):
    if not isinstance(expr_str, str) or not expr_str.strip() or len(expr_str) > 2048:
        raise ValueError("Expression must be a non-empty string up to 2048 characters")
    try:
        tree = ast.parse(expr_str.strip(), mode="eval")
    except SyntaxError as exc:
        raise ValueError(f"Invalid mathematical expression syntax: {exc.msg}") from None

    def visit(node):
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise ValueError("Unsupported literal in mathematical expression")
            if isinstance(node.value, float) and not math.isfinite(node.value):
                raise ValueError("Non-finite float literal")
            return sp.Integer(node.value) if isinstance(node.value, int) else sp.Float(node.value)
        if isinstance(node, ast.Name):
            if node.id in sym_map:
                return sym_map[node.id]
            if node.id in SAFE_CONSTS:
                return SAFE_CONSTS[node.id]
            raise ValueError(f"Unknown symbol or constant: {node.id}")
        if isinstance(node, ast.UnaryOp):
            operand = visit(node.operand)
            if isinstance(node.op, ast.UAdd):
                return +operand
            if isinstance(node.op, ast.USub):
                return -operand
            raise ValueError("Unsupported unary operator")
        if isinstance(node, ast.BinOp):
            left = visit(node.left)
            right = visit(node.right)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
            if isinstance(node.op, ast.Div):
                return left / right
            if isinstance(node.op, ast.Pow):
                if right.is_number and abs(float(right.evalf())) > 1000:
                    raise ValueError("Exponent magnitude exceeds safety limit (1000)")
                return left ** right
            raise ValueError("Unsupported binary operator")
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCS:
                raise ValueError("Unsupported function call in mathematical expression")
            if node.keywords:
                raise ValueError("Keyword arguments are not allowed in mathematical expressions")
            fn = SAFE_FUNCS[node.func.id]
            args = [visit(a) for a in node.args]
            return fn(*args)
        raise ValueError(f"Unsupported or unsafe expression syntax: {type(node).__name__}")

    return visit(tree)


def action_environment():
    return {
        "python": sys.version.split()[0],
        "sympy": sp.__version__,
        "scipy": scipy.__version__,
        "numpy": np.__version__,
        "pint": pint.__version__,
    }


def action_cas_verify_oscillator(params):
    mass = float(params.get("massKg", 1.0))
    stiffness = float(params.get("stiffnessNm", 4.0))
    amplitude = float(params.get("displacementM", 1.0))
    velocity = float(params.get("velocityMs", 0.0))

    m, k, t = sp.symbols("m k t", positive=True)
    omega = sp.sqrt(k / m)
    exact = amplitude * sp.cos(omega * t) + velocity / omega * sp.sin(omega * t)
    residual = sp.simplify(m * sp.diff(exact, t, 2) + k * exact)
    period_sym = sp.simplify(2 * sp.pi / omega)
    period_val = float(period_sym.subs({m: mass, k: stiffness}))
    return {
        "passed": residual == 0,
        "residual": float(residual),
        "formulaLatex": sp.latex(period_sym),
        "period": period_val,
        "omega": float(omega.subs({m: mass, k: stiffness})),
        "criterion": "m*x'' + k*x = 0",
    }


def action_cas_verify_identity(params):
    lhs_str = str(params["lhs"])
    rhs_str = str(params["rhs"])
    symbol_names = params.get("symbols") or []
    assumptions_in = params.get("assumptions") or {}
    sym_map = {}
    used_assumptions = {}
    for name in symbol_names:
        sname = str(name)
        domain = str(assumptions_in.get(sname, "real"))
        if domain not in ALLOWED_ASSUMPTIONS:
            raise ValueError(f"Unsupported assumption '{domain}' for symbol '{sname}'")
        sym_map[sname] = sp.Symbol(sname, **ALLOWED_ASSUMPTIONS[domain])
        used_assumptions[sname] = domain
    for sname, domain in assumptions_in.items():
        if str(sname) not in sym_map:
            d_str = str(domain)
            if d_str not in ALLOWED_ASSUMPTIONS:
                raise ValueError(f"Unsupported assumption '{d_str}' for symbol '{sname}'")
            sym_map[str(sname)] = sp.Symbol(str(sname), **ALLOWED_ASSUMPTIONS[d_str])
            used_assumptions[str(sname)] = d_str

    lhs = safe_parse_sympy(lhs_str, sym_map)
    rhs = safe_parse_sympy(rhs_str, sym_map)
    diff = sp.simplify(lhs - rhs)
    if diff == 0:
        status = "passed"
        passed = True
    elif diff.is_zero is False or diff.free_symbols:
        status = "failed"
        passed = False
    else:
        status = "inconclusive"
        passed = False
    return {
        "passed": passed,
        "status": status,
        "assumptions": used_assumptions,
        "lhs": str(lhs),
        "rhs": str(rhs),
        "simplifiedDiff": str(diff),
        "lhsLatex": sp.latex(lhs),
        "rhsLatex": sp.latex(rhs),
    }


def action_units_check(params):
    mode = params.get("mode", "oscillator")
    if mode == "convert":
        value = float(params["value"])
        from_unit = str(params["fromUnit"])
        to_unit = str(params["toUnit"])
        q = value * ureg(from_unit)
        try:
            converted = q.to(to_unit)
            return {
                "passed": True,
                "value": float(converted.magnitude),
                "unit": str(converted.units),
                "dimensionality": str(converted.dimensionality),
            }
        except pint.DimensionalityError as exc:
            return {
                "passed": False,
                "error": str(exc),
                "fromDimensionality": str(q.dimensionality),
                "toDimensionality": str(ureg(to_unit).dimensionality),
            }

    # Default: oscillator dimensional analysis via Pint
    mass_val = float(params.get("massKg", 1.0))
    stiffness_val = float(params.get("stiffnessNm", 4.0))
    mass_unit = str(params.get("massUnit", "kilogram"))
    stiffness_unit = str(params.get("stiffnessUnit", "newton / meter"))
    expected_unit = str(params.get("expectedUnit", "second"))
    trajectory_unit = str(params.get("trajectoryUnit", "meter"))
    expected_length_unit = str(params.get("expectedLengthUnit", "meter"))

    m_q = mass_val * ureg(mass_unit)
    k_q = stiffness_val * ureg(stiffness_unit)
    try:
        period_q = (2 * math.pi * (m_q / k_q) ** 0.5).to(expected_unit)
        dim_ok = True
        dim_error = None
        period_mag = float(period_q.magnitude)
        period_dim = str(period_q.dimensionality)
    except pint.DimensionalityError as exc:
        dim_ok = False
        dim_error = str(exc)
        period_mag = None
        period_dim = str((m_q / k_q).dimensionality)

    # Verify trajectory length unit matches expected SI meter (catches mm vs m 1000x mismatch!)
    scale_ok = False
    scale_factor = None
    scale_error = None
    try:
        ratio = (1.0 * ureg(trajectory_unit)).to(expected_length_unit)
        scale_factor = float(ratio.magnitude)
        scale_ok = abs(scale_factor - 1.0) <= 1e-12
        if not scale_ok:
            scale_error = f"Trajectory unit '{trajectory_unit}' scales by {scale_factor} relative to '{expected_length_unit}'"
    except pint.DimensionalityError as exc:
        scale_error = str(exc)

    passed = dim_ok and scale_ok
    return {
        "passed": passed,
        "period": period_mag,
        "periodUnit": expected_unit,
        "periodDimensionality": period_dim,
        "trajectoryUnit": trajectory_unit,
        "expectedLengthUnit": expected_length_unit,
        "scaleFactor": scale_factor,
        "error": dim_error or scale_error,
    }


def action_oscillator_solve(params):
    mass = float(params.get("massKg", 1.0))
    stiffness = float(params.get("stiffnessNm", 4.0))
    amplitude = float(params.get("displacementM", 1.0))
    velocity = float(params.get("velocityMs", 0.0))
    tolerance = float(params.get("toleranceM", 1e-6))
    seed_unit_error = bool(params.get("seedUnitError", False))

    m, k, t = sp.symbols("m k t", positive=True)
    omega = sp.sqrt(k / m)
    exact = amplitude * sp.cos(omega * t) + velocity / omega * sp.sin(omega * t)
    residual = sp.simplify(m * sp.diff(exact, t, 2) + k * exact)
    period = float((2 * sp.pi / omega).subs({m: mass, k: stiffness}))

    # Pint dimensional check (if seedUnitError is set, trajectory is in millimeters instead of meters)
    unit_res = action_units_check({
        "massKg": mass,
        "stiffnessNm": stiffness,
        "trajectoryUnit": "millimeter" if seed_unit_error else "meter",
        "expectedLengthUnit": "meter",
    })

    grid = np.linspace(0, 2 * period, 801)
    trajectory = solve_ivp(
        lambda _time, y: (y[1], -stiffness * y[0] / mass),
        (0, grid[-1]),
        (amplitude, velocity),
        t_eval=grid,
        rtol=1e-10,
        atol=1e-12,
    )
    if not trajectory.success:
        raise ValueError(trajectory.message)
    position = trajectory.y[0]
    if seed_unit_error:
        position = 1000.0 * position

    reference = sp.lambdify(t, exact.subs({m: mass, k: stiffness}), "numpy")(grid)
    error = float(np.max(np.abs(reference - position)))
    scale = max(float(np.max(np.abs(position))), 1e-12)
    points = " ".join(
        f"{10 + 480 * x / grid[-1]:.2f},{100 - 85 * y / scale:.2f}"
        for x, y in zip(grid, position)
    )
    figure = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 210">'
        f'<title>Displacement in metres over two periods ({2 * period:.6f} s)</title>'
        f'<path d="M10 100H490" stroke="gray"/><polyline points="{points}" '
        f'fill="none" stroke="#31747b" stroke-width="2"/>'
        f'<text x="10" y="205">x [m], range ±{scale:.4g} · t = 0…{2 * period:.4g} s</text></svg>'
    )
    unit_scale_err = 0.0 if unit_res["passed"] else abs((unit_res.get("scaleFactor") or 0.0) - 1.0)
    return {
        "period": period,
        "analyticalPeriod": period,
        "formulaLatex": sp.latex(2 * sp.pi / omega),
        "svg": figure,
        "checks": [
            {
                "name": "CAS residual",
                "engine": "cas",
                "criterion": "m*x'' + k*x = 0",
                "observed": float(residual),
                "expected": 0.0,
                "tolerance": 0.0,
                "passed": bool(residual == 0),
                "blocking": True,
            },
            {
                "name": "Pint SI units",
                "engine": "units",
                "criterion": "T = 2*pi*sqrt(m/k) in [s] and displacement in [m] (scaleFactor == 1)",
                "observed": float(unit_scale_err),
                "expected": 0.0,
                "tolerance": 1e-12,
                "unit": "meter",
                "passed": bool(unit_res["passed"]),
                "blocking": True,
                "details": unit_res,
            },
            {
                "name": "SciPy trajectory",
                "engine": "ode",
                "criterion": f"maximum absolute error <= {tolerance} m",
                "observed": error,
                "expected": 0.0,
                "tolerance": tolerance,
                "unit": "meter",
                "passed": bool(error <= tolerance),
                "blocking": True,
            },
        ],
    }


def action_numeric_compare(params):
    left = np.asarray(params["left"], dtype=float)
    right = np.asarray(params["right"], dtype=float)
    atol = float(params.get("atol", 1e-9))
    rtol = float(params.get("rtol", 1e-7))
    if left.shape != right.shape:
        return {"passed": False, "error": f"Shape mismatch: {left.shape} vs {right.shape}"}
    abs_err = float(np.max(np.abs(left - right))) if left.size else 0.0
    denom = np.maximum(np.abs(right), 1e-15)
    rel_err = float(np.max(np.abs(left - right) / denom)) if left.size else 0.0
    passed = bool(np.allclose(left, right, rtol=rtol, atol=atol))
    return {
        "passed": passed,
        "maxAbsError": abs_err,
        "maxRelError": rel_err,
        "atol": atol,
        "rtol": rtol,
    }


ACTIONS = {
    "environment": lambda _p: action_environment(),
    "cas.verify_oscillator": action_cas_verify_oscillator,
    "cas.verify_identity": action_cas_verify_identity,
    "units.check": action_units_check,
    "oscillator.solve": action_oscillator_solve,
    "verify.numeric_compare": action_numeric_compare,
}


def main():
    request = json.load(sys.stdin)
    action = request.get("action")
    params = request.get("params") or {}
    if action not in ACTIONS:
        raise ValueError(f"Unknown science worker action: {action}")
    result = ACTIONS[action](params)
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
