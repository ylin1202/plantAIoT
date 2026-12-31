from fastapi import FastAPI, File, UploadFile, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from engine import PlantAIEngine

# The photo queue is read by worker.py only, which runs in its own container.
app = FastAPI(
    title="AIoT Plant Diagnosis REST API",
    version="1.0.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Instantiate singleton AI inference engine
ai_engine = PlantAIEngine()

class DiagnosisResponse(BaseModel):
    diagnosis: str
    health_score: float | None   # None when the health model is missing or fails
    action_required: str

@app.get("/")
def health_check():
    return {
        "status": "online", 
        "service": "FastAPI Diagnosis Engine"
    }

@app.post("/api/v1/predict", response_model=DiagnosisResponse)
async def predict(
    file: UploadFile = File(...),
    soil_moisture: float = 50.0,
    temperature: float = 25.0,
    humidity: float = 60.0
):
    try:
        contents = await file.read()
        res = ai_engine.predict(contents, soil_moisture, temperature, humidity)
        return DiagnosisResponse(
            diagnosis=res["diagnosis"],
            health_score=res["health_score"],
            action_required=res["action_required"]
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Inference execution failed: {str(e)}")
