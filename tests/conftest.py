import pytest
from backend.engine import train_models


@pytest.fixture(scope="session")
def models():
    return train_models()
