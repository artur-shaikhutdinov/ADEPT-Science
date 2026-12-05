"""Frozen scientific worker. JSON input on stdin, one JSON result on stdout."""
import json
import sys

import numpy as np
import scipy
from scipy.integrate import solve_ivp
import sympy as sp


def environment():
    return dict(python=sys.version.split()[0], sympy=sp.__version__,
                scipy=scipy.__version__, numpy=np.__version__)


def solve(case):
    mass, stiffness = case["massKg"], case["stiffnessNm"]
    amplitude, velocity = case["displacementM"], case["velocityMs"]
    m, k, t = sp.symbols("m k t", positive=True)
    omega = sp.sqrt(k / m)
    exact = amplitude * sp.cos(omega*t) + velocity / omega * sp.sin(omega*t)
    residual = sp.simplify(m*sp.diff(exact, t, 2) + k*exact)
    period = float((2*sp.pi/omega).subs({m: mass, k: stiffness}))
    grid = np.linspace(0, 2*period, 801)
    trajectory = solve_ivp(lambda time, y: (y[1], -stiffness*y[0]/mass),
                           (0, grid[-1]), (amplitude, velocity), t_eval=grid,
                           rtol=1e-10, atol=1e-12)
    if not trajectory.success:
        raise ValueError(trajectory.message)
    position = trajectory.y[0]
    if case.get("seedUnitError"):
        position = 1000*position
    reference = sp.lambdify(t, exact.subs({m: mass, k: stiffness}), "numpy")(grid)
    error = float(np.max(np.abs(reference-position)))
    scale = max(float(np.max(np.abs(position))), 1e-12)
    points = " ".join(f"{10+480*x/grid[-1]:.2f},{100-85*y/scale:.2f}" for x,y in zip(grid, position))
    figure = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 210">'
              f'<title>Displacement in metres over two periods ({2*period:.6f} s)</title>'
              f'<path d="M10 100H490" stroke="gray"/><polyline points="{points}" '
              f'fill="none" stroke="#31747b" stroke-width="2"/>'
              f'<text x="10" y="205">x [m], range ±{scale:.4g} · t = 0…{2*period:.4g} s</text></svg>')
    return dict(period=period, svg=figure, checks=[
        dict(name="CAS residual", criterion="m*x'' + k*x = 0",
             observed=float(residual), passed=residual == 0),
        dict(name="SciPy trajectory", criterion=f"maximum absolute error <= {case['toleranceM']} m",
             observed=error, passed=error <= case["toleranceM"])])


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(environment() if request.get("environment") else solve(request),
                     allow_nan=False))
