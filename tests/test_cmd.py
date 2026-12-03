"""
Tests for the "visiomatic" command script
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

import os
import subprocess


def test_cmd():
    """
    Test command output (very basic right now).
    """
    env = os.environ.copy()
    for name in ("PYTEST_CURRENT_TEST", "COVERAGE_RUN", "COVERAGE_PROCESS_START"):
        env.pop(name, None)

    for flag, expected in (("--version", "VisiOmatic"), ("--help", "FITS image filename")):
        result = subprocess.run(
            ["visiomatic", flag], env=env, capture_output=True,
            text=True, check=True, timeout=15,
        )
        assert expected in result.stdout
