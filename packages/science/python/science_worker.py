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
from scipy.optimize import curve_fit
from scipy import stats as sp_stats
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


def action_compare_quantities(params):
    def compare(pair):
        a, b = pair
        left, right = a["unit"], b["unit"]
        try:
            def semantics(q):
                kind = _temp_input_kind(q["unit"])
                expected = {"delta": "interval", "absolute_offset": "absolute"}.get(kind)
                declared = q.get("temperatureSemantics")
                if declared and (not kind or expected and expected != declared):
                    raise ValueError("temperature")
                return declared or expected or ("absolute" if kind else None)
            if semantics(a) != semantics(b):
                return {"reason": "temperature_mismatch"}
            absolute = semantics(a) == "absolute"
            def convert(value):
                return float(ureg.Quantity(value, right).to(left).magnitude)
            val = convert(b["value"])
            delta = val - a["value"]
            scale = abs(convert(1) - convert(0))
            result = dict(convertedRight=val, delta=delta, unitsCompatible=True,
                          deltaUnit=_delta_unit_name(ureg.Unit(left)) if absolute and _is_offset_unit(left) else left,
                          ratio=None if absolute or a["value"] == 0 else val / a["value"])
            for method in ("GUM", "MC"):
                u = b.get("uncertainty" + method)
                if u is not None:
                    result["converted" + method] = u * scale
            if b.get("intervalLow") is not None:
                lo, hi = convert(b["intervalLow"]), convert(b["intervalHigh"])
                result["convertedInterval"] = [lo, hi]
                if a.get("intervalLow") is not None and a.get("coverageProbability") and a.get("coverageProbability") == b.get("coverageProbability"):
                    result["intervalsOverlap"] = max(lo, a["intervalLow"]) <= min(hi, a["intervalHigh"])
            json.dumps(result, allow_nan=False)
            return result
        except Exception:
            return {"reason": "incompatible_or_invalid_unit"}
    return {"items": [compare(pair) for pair in params["pairs"]]}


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
    unit = "mm" if seed_unit_error else "m"
    figure = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 210">'
        f'<title>Displacement in {unit} over two periods ({2 * period:.6f} s)</title>'
        f'<path d="M10 100H490" stroke="gray"/><polyline points="{points}" '
        f'fill="none" stroke="#31747b" stroke-width="2"/>'
        f'<text x="10" y="205">x [{unit}], range ±{scale:.4g} · t = 0…{2 * period:.4g} s</text></svg>'
    )
    unit_scale_err = 0.0 if unit_res["passed"] else abs((unit_res.get("scaleFactor") or 0.0) - 1.0)
    return {
        "period": period,
        "analyticalPeriod": period,
        "samples": {"t": grid.tolist(), "x": position.tolist(), "v": trajectory.y[1].tolist(),
                    "reference": np.broadcast_to(reference, grid.shape).tolist(),
                    "residual": (position - reference).tolist()},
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


def _build_correlation_matrix(names, params):
    n = len(names)
    idx = {name: i for i, name in enumerate(names)}
    corr = np.eye(n, dtype=float)
    if params.get("correlationMatrix") is not None:
        raw = np.asarray(params["correlationMatrix"], dtype=float)
        if raw.shape != (n, n):
            raise ValueError(f"correlationMatrix must have shape ({n}, {n})")
        corr = raw
    for entry in params.get("correlations") or []:
        left = str(entry["left"])
        right = str(entry["right"])
        r = float(entry["r"])
        if left not in idx or right not in idx:
            raise ValueError(f"Unknown variable in correlation: {left}, {right}")
        if not (-1.0 <= r <= 1.0):
            raise ValueError(f"Correlation r must be in [-1, 1], got {r}")
        i, j = idx[left], idx[right]
        corr[i, j] = r
        corr[j, i] = r
    if not np.allclose(corr, corr.T, atol=1e-9):
        raise ValueError("Correlation matrix must be symmetric")
    if not np.allclose(np.diag(corr), 1.0, atol=1e-9):
        raise ValueError("Correlation matrix diagonal entries must equal 1")
    if np.any(corr < -1.0 - 1e-9) or np.any(corr > 1.0 + 1e-9):
        raise ValueError("Correlation matrix entries must lie in [-1, 1]")
    eigvals = np.linalg.eigvalsh(corr)
    if float(np.min(eigvals)) < -1e-9:
        raise ValueError("Correlation matrix is not positive semi-definite")
    return corr


def _sample_marginal(u_uniform, nominal, std, dist, dof):
    u = np.clip(u_uniform, 1e-12, 1.0 - 1e-12)
    if dist == "uniform":
        half_w = math.sqrt(3.0) * std
        return nominal + (2.0 * u - 1.0) * half_w
    if dist == "triangular":
        half_w = math.sqrt(6.0) * std
        tri = np.where(u < 0.5, np.sqrt(2.0 * u) - 1.0, 1.0 - np.sqrt(2.0 * (1.0 - u)))
        return nominal + tri * half_w
    if dist == "student_t":
        nu = float(dof) if (dof is not None and float(dof) > 2.0) else 5.0
        scale = std * math.sqrt((nu - 2.0) / nu)
        return nominal + sp_stats.t.ppf(u, df=nu) * scale
    return nominal + sp_stats.norm.ppf(u) * std


def _is_offset_unit(unit_str: str) -> bool:
    try:
        q0 = ureg.Quantity(0.0, unit_str)
        return abs(float(q0.to_base_units().magnitude)) > 1e-12
    except Exception:
        return False


def _delta_unit_name(unit_obj) -> str:
    s = str(unit_obj)
    if s.startswith("delta_"):
        return s
    return "delta_" + s


def _temp_input_kind(unit_str):
    if not unit_str:
        return None
    low = str(unit_str).strip().lower()
    if low.startswith("delta_") or low in ("Δ°c", "Δ°f", "Δk"):
        try:
            q = ureg.Quantity(1.0, unit_str)
            if q.is_compatible_with("kelvin"):
                return "delta"
        except Exception:
            pass
    if _is_offset_unit(unit_str):
        try:
            if ureg.Quantity(0.0, unit_str).is_compatible_with("kelvin"):
                return "absolute_offset"
        except Exception:
            pass
    try:
        q = ureg.Quantity(1.0, unit_str)
        if q.is_compatible_with("kelvin"):
            if str(q.units).startswith("delta_"):
                return "delta"
            return "absolute_kelvin"
    except Exception:
        pass
    return None


def _analyze_temperature_semantics(formula_str: str, sym_temp_kind: dict):
    """Affine-space analyzer for temperature expressions.

    Returns (is_pure_temp: bool, alpha: float, used_offset_abs: bool) where:
      - alpha == 0.0  => temperature interval / difference (e.g., T2 - T1, dT1 + dT2)
      - alpha == 1.0  => absolute temperature (e.g., T1 + dT, (T1 + T2) / 2)
      - other alpha   => physically ambiguous combination of absolute temperatures (e.g., T1 + T2 => alpha=2)
    """
    tree = ast.parse(formula_str.strip(), mode="eval")

    def visit(node):
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
            return (False, 0.0, False, float(node.value))
        if isinstance(node, ast.Name):
            kind = sym_temp_kind.get(node.id)
            if kind == "delta":
                return (True, 0.0, False, None)
            if kind == "absolute_offset":
                return (True, 1.0, True, None)
            if kind == "absolute_kelvin":
                return (True, 1.0, False, None)
            return (False, 0.0, False, None)
        if isinstance(node, ast.UnaryOp):
            is_t, alpha, off, val = visit(node.operand)
            if isinstance(node.op, ast.UAdd):
                return (is_t, alpha, off, val)
            if isinstance(node.op, ast.USub):
                return (is_t, -alpha, off, (-val if val is not None else None))
            return (False, 0.0, False, None)
        if isinstance(node, ast.BinOp):
            lt, la, lo, lv = visit(node.left)
            rt, ra, ro, rv = visit(node.right)
            if isinstance(node.op, ast.Add):
                if lt and rt:
                    return (True, la + ra, lo or ro, None)
                if not lt and not rt and lv is not None and rv is not None:
                    return (False, 0.0, False, lv + rv)
                return (lt or rt, la + ra, lo or ro, None)
            if isinstance(node.op, ast.Sub):
                if lt and rt:
                    return (True, la - ra, lo or ro, None)
                if not lt and not rt and lv is not None and rv is not None:
                    return (False, 0.0, False, lv - rv)
                return (lt or rt, la - ra, lo or ro, None)
            if isinstance(node.op, ast.Mult):
                if lt and not rt and rv is not None:
                    return (True, la * rv, lo, None)
                if rt and not lt and lv is not None:
                    return (True, ra * lv, ro, None)
                if not lt and not rt and lv is not None and rv is not None:
                    return (False, 0.0, False, lv * rv)
                return (False, 0.0, False, None)
            if isinstance(node.op, ast.Div):
                if lt and not rt and rv is not None and rv != 0.0:
                    return (True, la / rv, lo, None)
                if not lt and not rt and lv is not None and rv is not None and rv != 0.0:
                    return (False, 0.0, False, lv / rv)
                return (False, 0.0, False, None)
            return (False, 0.0, False, None)
        return (False, 0.0, False, None)

    is_t, alpha, off, _ = visit(tree)
    return is_t, alpha, off


def action_metrology_propagate_uncertainty(params):
    formula_str = str(params["formula"])
    raw_inputs = params.get("inputs") or []
    if not isinstance(raw_inputs, list) or len(raw_inputs) == 0:
        raise ValueError("inputs must be a non-empty list of input quantities")

    coverage_prob = float(params.get("coverageProbability", 0.95))
    if not (0.0 < coverage_prob < 1.0):
        raise ValueError("coverageProbability must be strictly between 0 and 1")
    mc_samples = int(params.get("monteCarloSamples", 20000))
    mc_samples = max(500, min(200000, mc_samples))
    seed = int(params.get("seed", 42))
    output_unit = params.get("outputUnit")

    names = []
    sym_map = {}
    orig_nominals = []
    orig_uncertainties = []
    orig_units = []
    nominals_si = []
    uncertainties_si = []
    units_si = []
    types = []
    dofs = []
    dists = []

    for item in raw_inputs:
        name = str(item["name"])
        val = float(item["value"])
        unc = float(item["uncertainty"])
        if unc < 0 or not math.isfinite(val) or not math.isfinite(unc):
            raise ValueError(f"Invalid value/uncertainty for input '{name}'")
        raw_unit = item.get("unit")
        unit_str = str(raw_unit).strip() if raw_unit is not None and str(raw_unit).strip() else None

        if unit_str is not None:
            q_val = ureg.Quantity(val, unit_str)
            q_si = q_val.to_base_units()
            val_si = float(q_si.magnitude)
            unit_si = q_si.units
            if _is_offset_unit(unit_str):
                delta_u = _delta_unit_name(q_val.units)
                unc_si = float(ureg.Quantity(unc, delta_u).to_base_units().magnitude)
            else:
                unc_si = float(ureg.Quantity(unc, unit_str).to_base_units().magnitude)
        else:
            val_si = val
            unc_si = unc
            unit_si = None

        names.append(name)
        sym_map[name] = sp.Symbol(name, real=True)
        orig_nominals.append(val)
        orig_uncertainties.append(unc)
        orig_units.append(unit_str)
        nominals_si.append(val_si)
        uncertainties_si.append(unc_si)
        units_si.append(unit_si)
        types.append(str(item.get("type", "B")).upper())
        dof_val = item.get("dof")
        dofs.append(None if dof_val is None else float(dof_val))
        dists.append(str(item.get("distribution", "normal")).lower())

    expr = safe_parse_sympy(formula_str, sym_map)
    subs_si = {sym_map[n]: v for n, v in zip(names, nominals_si)}
    y_nom_si = float(expr.evalf(subs=subs_si))
    if not math.isfinite(y_nom_si):
        raise ValueError("Formula evaluates to non-finite value at nominal inputs")

    # Pint dimensional verification & unified affine output conversion (y_out = y_si * out_scale + out_offset)
    resolved_unit = None
    out_scale = 1.0
    out_offset = 0.0
    y_nom = y_nom_si
    temp_semantics = None
    sym_temp_kind = {n: _temp_input_kind(u) for n, u in zip(names, orig_units)}
    if any(u is not None for u in units_si):
        try:
            q_si_inputs = [
                ureg.Quantity(v_si, u_si) if u_si is not None else v_si
                for v_si, u_si in zip(nominals_si, units_si)
            ]
            fn_q = sp.lambdify(
                [sym_map[n] for n in names],
                expr,
                modules={
                    "sqrt": np.sqrt,
                    "sin": np.sin,
                    "cos": np.cos,
                    "tan": np.tan,
                    "exp": np.exp,
                    "log": np.log,
                    "pi": math.pi,
                },
            )
            q_out_si = fn_q(*q_si_inputs)
            if hasattr(q_out_si, "units"):
                q_out_base = q_out_si.to_base_units()
                y_nom_si = float(q_out_base.magnitude)

                # Preserve absolute vs interval temperature semantics (P1-1)
                if q_out_base.is_compatible_with("kelvin"):
                    is_pure_temp, alpha, _used_offset_abs = _analyze_temperature_semantics(formula_str, sym_temp_kind)
                    if is_pure_temp:
                        if abs(alpha) < 1e-9:
                            temp_semantics = "interval"
                        elif abs(alpha - 1.0) < 1e-9:
                            temp_semantics = "absolute"
                        else:
                            raise ValueError(
                                f"Ambiguous combination of absolute temperatures (affine weight {alpha:g}): "
                                "convert one operand to a temperature interval (e.g. 'delta_degC' or 'delta_degF') "
                                "or express an explicit affine combination."
                            )

                if output_unit:
                    out_temp_kind = _temp_input_kind(str(output_unit))
                    if temp_semantics == "interval" and out_temp_kind == "absolute_offset":
                        canon_u = str(ureg.Unit(str(output_unit)))
                        suggested = (
                            "delta_degC"
                            if "celsius" in canon_u.lower()
                            else "delta_degF"
                            if "fahrenheit" in canon_u.lower()
                            else _delta_unit_name(canon_u)
                        )
                        raise ValueError(
                            f"Temperature difference (interval) cannot be converted to absolute unit '{output_unit}'; "
                            f"use '{suggested}' (or 'K') instead."
                        )
                    if temp_semantics == "absolute" and out_temp_kind == "delta":
                        raise ValueError(
                            f"Absolute temperature cannot be expressed as temperature interval '{output_unit}'."
                        )

                    if temp_semantics == "interval" and out_temp_kind == "delta":
                        out_scale = float(ureg.Quantity(1.0, q_out_base.units).to(str(output_unit)).magnitude)
                        out_offset = 0.0
                        y_nom = y_nom_si * out_scale
                        resolved_unit = str(ureg.Unit(str(output_unit)))
                    else:
                        q_target = q_out_base.to(str(output_unit))
                        y_nom = float(q_target.magnitude)
                        resolved_unit = str(q_target.units)
                        if _is_offset_unit(str(output_unit)):
                            delta_out = _delta_unit_name(q_target.units)
                            out_scale = float(ureg.Quantity(1.0, q_out_base.units).to(delta_out).magnitude)
                            out_offset = y_nom - y_nom_si * out_scale
                        else:
                            out_scale = float(ureg.Quantity(1.0, q_out_base.units).to(str(output_unit)).magnitude)
                            out_offset = 0.0
                else:
                    y_nom = y_nom_si
                    resolved_unit = str(q_out_base.units)
                    out_scale = 1.0
                    out_offset = 0.0
            elif output_unit:
                resolved_unit = str(output_unit)
        except pint.DimensionalityError as exc:
            raise ValueError(f"Unit dimensionality error in metrology formula: {exc}") from None
    elif output_unit:
        resolved_unit = str(output_unit)

    # GUM partial derivatives & correlated covariance propagation in coherent base-SI coordinates
    sensitivities = []
    for n in names:
        d_expr = sp.diff(expr, sym_map[n])
        c_val = float(d_expr.evalf(subs=subs_si)) * out_scale
        sensitivities.append(c_val)
    c_vec = np.asarray(sensitivities, dtype=float)
    u_vec_si = np.asarray(uncertainties_si, dtype=float)
    corr = _build_correlation_matrix(names, params)
    cov_si = np.outer(u_vec_si, u_vec_si) * corr
    variance_gum = float(c_vec @ cov_si @ c_vec)
    u_c = math.sqrt(max(0.0, variance_gum))

    # Welch-Satterthwaite effective degrees of freedom
    ws_denom = 0.0
    for c_i, u_i, nu_i in zip(sensitivities, uncertainties_si, dofs):
        if nu_i is not None and nu_i > 0 and math.isfinite(nu_i):
            ws_denom += ((c_i * u_i) ** 4) / nu_i
    if ws_denom > 0.0 and u_c > 0.0:
        nu_eff = (u_c ** 4) / ws_denom
        k_factor = float(sp_stats.t.ppf(0.5 + coverage_prob / 2.0, df=nu_eff))
    else:
        nu_eff = None
        k_factor = float(sp_stats.norm.ppf(0.5 + coverage_prob / 2.0))
    u_expanded = k_factor * u_c

    budget = []
    for i, n in enumerate(names):
        var_i = (sensitivities[i] * uncertainties_si[i]) ** 2
        share = (100.0 * var_i / variance_gum) if variance_gum > 0 else 0.0
        budget.append({
            "name": n,
            "value": orig_nominals[i],
            "uncertainty": orig_uncertainties[i],
            "unit": orig_units[i],
            "normalizedValue": nominals_si[i],
            "normalizedUncertainty": uncertainties_si[i],
            "normalizedUnit": str(units_si[i]) if units_si[i] is not None else None,
            "type": types[i],
            "dof": dofs[i],
            "distribution": dists[i],
            "sensitivity": sensitivities[i],
            "varianceContribution": var_i,
            "sharePct": share,
        })

    # Correlated Monte Carlo (JCGM 101) in the EXACT SAME base-SI coordinates
    rng = np.random.default_rng(seed)
    n_vars = len(names)
    z = rng.standard_normal(size=(mc_samples, n_vars))
    eigvals, eigvecs = np.linalg.eigh(corr)
    eigvals = np.maximum(eigvals, 0.0)
    transform = eigvecs @ np.diag(np.sqrt(eigvals))
    z_corr = z @ transform.T
    u_copula = sp_stats.norm.cdf(z_corr)
    samples_si = []
    for i in range(n_vars):
        if uncertainties_si[i] == 0.0:
            samples_si.append(np.full(mc_samples, nominals_si[i], dtype=float))
        else:
            samples_si.append(
                _sample_marginal(u_copula[:, i], nominals_si[i], uncertainties_si[i], dists[i], dofs[i])
            )

    fn_np = sp.lambdify([sym_map[n] for n in names], expr, "numpy")
    y_mc_si = np.asarray(fn_np(*samples_si), dtype=float)
    y_mc = y_mc_si * out_scale + out_offset
    finite_mask = np.isfinite(y_mc)
    y_mc = y_mc[finite_mask]
    if y_mc.size < 100:
        raise ValueError("Monte Carlo evaluation produced too few finite samples")

    mc_mean = float(np.mean(y_mc))
    mc_std = float(np.std(y_mc, ddof=1))
    mc_median = float(np.median(y_mc))
    alpha = 1.0 - coverage_prob
    low_q = float(np.quantile(y_mc, alpha / 2.0))
    high_q = float(np.quantile(y_mc, 1.0 - alpha / 2.0))
    upper_half = high_q - mc_mean
    lower_half = mc_mean - low_q
    width = high_q - low_q
    asymmetric = bool(width > 1e-15 and abs(upper_half - lower_half) / width > 0.05)

    # Split-half convergence diagnostic
    mid = y_mc.size // 2
    half_mean_diff = float(abs(np.mean(y_mc[:mid]) - np.mean(y_mc[mid:])))
    half_std_diff = float(abs(np.std(y_mc[:mid], ddof=1) - np.std(y_mc[mid:], ddof=1)))
    converged = bool(
        half_mean_diff <= max(0.05 * mc_std, 1e-12)
        and half_std_diff <= max(0.05 * mc_std, 1e-12)
    )

    # Near-zero guard (P1-04): avoid dividing by near-zero nominal mean
    near_zero = bool(abs(y_nom) <= max(1e-12, u_c))
    abs_diff_mean = float(abs(mc_mean - y_nom))
    abs_diff_std = float(abs(mc_std - u_c))
    rel_diff_pct = None if near_zero else float(100.0 * abs_diff_mean / abs(y_nom))
    std_scale = max(u_c, mc_std, 1e-15)
    gum_mc_consistent = bool(abs_diff_mean <= 0.25 * std_scale and abs_diff_std <= 0.25 * std_scale)

    return {
        "formula": formula_str,
        "formulaLatex": sp.latex(expr),
        "value": y_nom,
        "unit": resolved_unit,
        "temperatureSemantics": temp_semantics,
        "uncertaintyGUM": u_c,
        "expandedUncertaintyGUM": u_expanded,
        "coverageFactor": k_factor,
        "effectiveDof": nu_eff,
        "coverageProbability": coverage_prob,
        "uncertaintyMC": mc_std,
        "mcMean": mc_mean,
        "mcMedian": mc_median,
        "intervalLow": low_q,
        "intervalHigh": high_q,
        "asymmetric": asymmetric,
        "nearZero": near_zero,
        "absDiffMean": abs_diff_mean,
        "absDiffStd": abs_diff_std,
        "relDiffPct": rel_diff_pct,
        "gumMcConsistent": gum_mc_consistent,
        "convergence": {
            "samples": int(y_mc.size),
            "seed": seed,
            "halfMeanDiff": half_mean_diff,
            "halfStdDiff": half_std_diff,
            "converged": converged,
        },
        "correlationMatrix": corr.tolist(),
        "covarianceTerms": [{"left": names[i], "right": names[j],
                             "varianceContribution": float(2 * c_vec[i] * c_vec[j] * cov_si[i,j])}
                            for i in range(n_vars) for j in range(i) if corr[i,j] != 0],
        "budget": budget,
    }


def action_metrology_calibration_fit(params):
    x = np.asarray(params["x"], dtype=float)
    y = np.asarray(params["y"], dtype=float)
    if x.ndim != 1 or y.ndim != 1 or x.size != y.size or x.size < 3:
        raise ValueError("x and y must be 1-D arrays of equal length >= 3")
    sigma_raw = params.get("sigmaY")
    sigma_y = None if sigma_raw is None else np.asarray(sigma_raw, dtype=float)
    if sigma_y is not None and (sigma_y.shape != y.shape or np.any(sigma_y <= 0)):
        raise ValueError("sigmaY must match y shape with strictly positive entries")

    model_name = str(params.get("model", "linear")).lower()
    if model_name == "linear":
        fn = lambda t, a, b: a * t + b
        param_names = ["slope", "intercept"]
        p0 = [1.0, 0.0]
    elif model_name == "quadratic":
        fn = lambda t, a, b, c: a * t ** 2 + b * t + c
        param_names = ["a", "b", "c"]
        p0 = [0.1, 1.0, 0.0]
    elif model_name == "power":
        fn = lambda t, a, b: a * np.power(np.maximum(t, 1e-12), b)
        param_names = ["a", "b"]
        p0 = [1.0, 1.0]
    elif model_name == "exponential":
        fn = lambda t, a, b: a * np.exp(b * t)
        param_names = ["a", "b"]
        p0 = [1.0, 0.1]
    else:
        raise ValueError(f"Unsupported calibration fit model: {model_name}")

    popt, pcov = curve_fit(
        fn,
        x,
        y,
        p0=p0,
        sigma=sigma_y,
        absolute_sigma=(sigma_y is not None),
        maxfev=10000,
    )
    y_fit = fn(x, *popt)
    residuals = y - y_fit
    dof = int(x.size - len(popt))
    if sigma_y is not None:
        chi2 = float(np.sum((residuals / sigma_y) ** 2))
    else:
        chi2 = float(np.sum(residuals ** 2))
    reduced_chi2 = float(chi2 / dof) if dof > 0 else None
    ss_tot = float(np.sum((y - np.mean(y)) ** 2))
    ss_res = float(np.sum(residuals ** 2))
    r2 = float(1.0 - ss_res / ss_tot) if ss_tot > 0 else 1.0
    unc = np.sqrt(np.maximum(np.diag(pcov), 0.0))

    # Build clean SVG fit plot
    x_min, x_max = float(np.min(x)), float(np.max(x))
    y_all = np.concatenate([y, y_fit])
    y_min, y_max = float(np.min(y_all)), float(np.max(y_all))
    x_span = max(x_max - x_min, 1e-12)
    y_span = max(y_max - y_min, 1e-12)
    px = lambda v: 36.0 + 444.0 * (v - x_min) / x_span
    py = lambda v: 180.0 - 156.0 * (v - y_min) / y_span
    order = np.argsort(x)
    line_pts = " ".join(f"{px(float(x[i])):.2f},{py(float(y_fit[i])):.2f}" for i in order)
    dots = "".join(
        f'<circle cx="{px(float(xi)):.2f}" cy="{py(float(yi)):.2f}" r="3.2" fill="#3b82f6"/>'
        for xi, yi in zip(x, y)
    )
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 210">'
        f'<title>Calibration fit ({model_name})</title>'
        f'<polyline points="{line_pts}" fill="none" stroke="#10b981" stroke-width="2"/>'
        f'{dots}'
        f'<text x="36" y="202" font-size="11">model={model_name}, R2={r2:.5f}, chi2_red={reduced_chi2 if reduced_chi2 is not None else 0:.4g}</text>'
        f'</svg>'
    )

    return {
        "model": model_name,
        "parameters": {name: float(val) for name, val in zip(param_names, popt)},
        "uncertainties": {name: float(val) for name, val in zip(param_names, unc)},
        "covarianceMatrix": [[float(v) for v in row] for row in pcov],
        "chi2": chi2,
        "dof": dof,
        "reducedChi2": reduced_chi2,
        "r2": r2,
        "residuals": [float(v) for v in residuals],
        "series": {
            "x": [float(v) for v in x],
            "y": [float(v) for v in y],
            "sigmaY": None if sigma_y is None else [float(v) for v in sigma_y],
            "yFit": [float(v) for v in y_fit],
            "residuals": [float(v) for v in residuals],
        },
        "svg": svg,
    }


UNIT_DIM_SUFFIXES = {
    "_m": "length",
    "_mm": "length",
    "_cm": "length",
    "_km": "length",
    "_s": "time",
    "_ms": "time",
    "_kg": "mass",
    "_g": "mass",
    "_n": "force",
    "_v": "voltage",
    "_a": "current",
    "_ohm": "resistance",
    "_w": "power",
    "_j": "energy",
    "_pa": "pressure",
    "_k": "temperature_abs",
    "_c": "temperature_offset",
    "_degc": "temperature_offset",
    "_hz": "frequency",
}


def _infer_var_dim(name: str):
    low = name.lower()
    for suffix, dim in sorted(UNIT_DIM_SUFFIXES.items(), key=lambda kv: -len(kv[0])):
        if low.endswith(suffix) and len(low) > len(suffix):
            return dim
    return None


def action_metrology_audit_units(params):
    source = str(params.get("source") or "")
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return {
            "passed": False,
            "errorCount": 1,
            "warningCount": 0,
            "findings": [
                {
                    "severity": "error",
                    "code": "SYNTAX_ERROR",
                    "line": exc.lineno or 1,
                    "message": f"Python syntax error: {exc.msg}",
                    "explanation": "Source code could not be parsed for unit auditing.",
                }
            ],
        }

    findings = []
    has_pint = "pint" in source or "UnitRegistry" in source
    dim_vars = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            if _infer_var_dim(node.id):
                dim_vars.add(node.id)

        # Error 1: Adding or subtracting variables with incompatible inferred physical dimensions
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub)):
            if isinstance(node.left, ast.Name) and isinstance(node.right, ast.Name):
                dl = _infer_var_dim(node.left.id)
                dr = _infer_var_dim(node.right.id)
                if dl and dr and dl != dr:
                    findings.append({
                        "severity": "error",
                        "code": "INCOMPATIBLE_UNIT_ADDITION",
                        "line": getattr(node, "lineno", 1),
                        "message": f"Incompatible dimensions added/subtracted: '{node.left.id}' ({dl}) and '{node.right.id}' ({dr})",
                        "explanation": "Physical quantities with different dimensions cannot be added or subtracted directly.",
                    })

        # Error 2: Multiplying/dividing by offset Celsius temperature directly
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Mult, ast.Div)):
            for operand in (node.left, node.right):
                if isinstance(operand, ast.Name) and _infer_var_dim(operand.id) == "temperature_offset":
                    findings.append({
                        "severity": "error",
                        "code": "OFFSET_TEMPERATURE_ARITHMETIC",
                        "line": getattr(node, "lineno", 1),
                        "message": f"Direct multiplicative/divisive arithmetic on offset temperature '{operand.id}'",
                        "explanation": "Offset temperatures (degC) must be converted to absolute Kelvin before multiplication or division.",
                    })

        # Error 3: Passing dimensioned variable to transcendental function (exp, log, sin, cos, tan)
        if isinstance(node, ast.Call):
            fn_name = None
            if isinstance(node.func, ast.Name):
                fn_name = node.func.id
            elif isinstance(node.func, ast.Attribute):
                fn_name = node.func.attr
            if fn_name in ("exp", "log", "log10", "sin", "cos", "tan") and node.args:
                arg0 = node.args[0]
                if isinstance(arg0, ast.Name):
                    d0 = _infer_var_dim(arg0.id)
                    if d0 is not None:
                        findings.append({
                            "severity": "error",
                            "code": "DIMENSIONED_TRANSCENDENTAL_ARG",
                            "line": getattr(node, "lineno", 1),
                            "message": f"Dimensioned quantity '{arg0.id}' ({d0}) passed to '{fn_name}()'",
                            "explanation": "Transcendental functions require dimensionless arguments; normalize by a reference scale first.",
                        })

        # Warning: Bare magic physical constant assigned without unit suffix or Pint
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            tname = node.targets[0].id
            if (
                isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, float)
                and not _infer_var_dim(tname)
                and tname.lower() in ("g", "c", "r", "k", "m", "t", "p", "v", "l", "mass", "length", "temp", "pressure")
                and not has_pint
            ):
                findings.append({
                    "severity": "warning",
                    "code": "BARE_PHYSICAL_CONSTANT",
                    "line": getattr(node, "lineno", 1),
                    "message": f"Physical variable '{tname}' assigned bare float {node.value.value} without unit suffix or Pint Quantity",
                    "explanation": "Attach explicit SI units via Pint or a unit suffix (e.g. mass_kg) to enable dimensional checks.",
                })

    if len(dim_vars) >= 2 and not has_pint:
        findings.append({
            "severity": "warning",
            "code": "MISSING_UNIT_REGISTRY",
            "line": 1,
            "message": f"Multiple unit-suffixed quantities ({', '.join(sorted(dim_vars)[:4])}) used without Pint UnitRegistry",
            "explanation": "Using Pint quantities provides runtime dimensional enforcement in addition to static naming checks.",
        })

    errors = [f for f in findings if f["severity"] == "error"]
    warnings = [f for f in findings if f["severity"] == "warning"]
    return {
        "passed": len(errors) == 0,
        "errorCount": len(errors),
        "warningCount": len(warnings),
        "findings": findings,
    }


def action_verify_statistical_equivalence(params):
    method = str(params.get("method") or "")
    if method not in ("tost_mean", "ci_equivalence"):
        raise ValueError(f"Unsupported statistical equivalence method: '{method}'")
    raw_samples = params.get("samples")
    if not isinstance(raw_samples, list) or len(raw_samples) < 2:
        raise ValueError("Statistical equivalence requires at least 2 numeric samples")
    arr = np.asarray(raw_samples, dtype=float)
    if not np.all(np.isfinite(arr)):
        raise ValueError("All statistical samples must be finite numbers")
    ref = float(params["referenceValue"])
    margin = float(params["equivalenceMargin"])
    conf = float(params["confidenceLevel"])
    if not math.isfinite(ref) or not math.isfinite(margin) or margin <= 0.0:
        raise ValueError("referenceValue must be finite and equivalenceMargin must be > 0")
    if not (0.0 < conf < 1.0):
        raise ValueError("confidenceLevel must be strictly between 0 and 1")

    n = int(arr.size)
    df = n - 1
    mean = float(np.mean(arr))
    std = float(np.std(arr, ddof=1))
    se = std / math.sqrt(n)
    alpha = 1.0 - conf
    diff = mean - ref

    if method == "tost_mean":
        # Schuirmann Two One-Sided Tests (TOST) at significance alpha = 1 - confidenceLevel
        if se == 0.0:
            passed = bool(abs(diff) < margin)
            p_value = 0.0 if passed else 1.0
            ci_low = mean
            ci_high = mean
        else:
            t1 = (diff + margin) / se
            t2 = (diff - margin) / se
            p1 = float(1.0 - sp_stats.t.cdf(t1, df=df))
            p2 = float(sp_stats.t.cdf(t2, df=df))
            p_value = max(p1, p2)
            passed = bool(p_value < alpha)
            # Standard (1 - 2*alpha) two-sided CI corresponds directly to TOST at level alpha
            t_crit = float(sp_stats.t.ppf(1.0 - alpha, df=df))
            ci_low = mean - t_crit * se
            ci_high = mean + t_crit * se
        return {
            "method": method,
            "passed": passed,
            "n": n,
            "df": df,
            "mean": mean,
            "std": std,
            "se": se,
            "referenceValue": ref,
            "equivalenceMargin": margin,
            "confidenceLevel": conf,
            "pValue": p_value,
            "ciLow": ci_low,
            "ciHigh": ci_high,
        }

    # ci_equivalence: two-sided (1 - alpha) Student-t CI strictly inside [ref - margin, ref + margin]
    if se == 0.0:
        ci_low = mean
        ci_high = mean
        passed = bool(abs(diff) < margin)
    else:
        t_crit = float(sp_stats.t.ppf(1.0 - alpha / 2.0, df=df))
        ci_low = mean - t_crit * se
        ci_high = mean + t_crit * se
        passed = bool(ci_low >= ref - margin and ci_high <= ref + margin)
    return {
        "method": method,
        "passed": passed,
        "n": n,
        "df": df,
        "mean": mean,
        "std": std,
        "se": se,
        "referenceValue": ref,
        "equivalenceMargin": margin,
        "confidenceLevel": conf,
        "pValue": None,
        "ciLow": ci_low,
        "ciHigh": ci_high,
    }


ACTIONS = {
    "environment": lambda _p: action_environment(),
    "cas.verify_oscillator": action_cas_verify_oscillator,
    "cas.verify_identity": action_cas_verify_identity,
    "units.check": action_units_check,
    "quantity.compare": action_compare_quantities,
    "oscillator.solve": action_oscillator_solve,
    "verify.numeric_compare": action_numeric_compare,
    "verify.statistical_equivalence": action_verify_statistical_equivalence,
    "metrology.propagate_uncertainty": action_metrology_propagate_uncertainty,
    "metrology.calibration_fit": action_metrology_calibration_fit,
    "metrology.audit_units": action_metrology_audit_units,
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
