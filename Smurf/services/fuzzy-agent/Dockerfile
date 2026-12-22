FROM python:3.10-slim

WORKDIR /app

# Install dependencies
RUN pip install --no-cache-dir --no-deps --index-url https://download.pytorch.org/whl/cpu 'torch>=2.1.0'
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && pip check

# Copy source code
COPY . .

# Expose port
EXPOSE 5000

# Run Flask application with Gunicorn
CMD ["gunicorn", "--bind", "0.0.0.0:5000", "main:create_worker_app()"]
