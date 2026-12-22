import { BadRequestException, Body, Controller, Get, Optional, Put } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EventsGateway } from './modules/websocket/events.gateway';

// Illustrative ranges for the simulator, not agronomic prescriptions.
const presets = [
  { name: 'Cà chua', stage: 'Ra hoa', soil: [45, 65], temperature: [20, 32], humidity: [55, 80] },
  { name: 'Xà lách', stage: 'Phát triển lá', soil: [55, 75], temperature: [16, 26], humidity: [60, 85] },
  { name: 'Nha đam', stage: 'Sinh trưởng', soil: [20, 40], temperature: [20, 35], humidity: [35, 65] },
];

@Controller('api/v1/crops')
export class CropController {
  private readonly dir = process.env.CROP_DIR || join(homedir(), '.agrimind', 'profiles');
  private readonly path = join(this.dir, 'zone-a.json');
  constructor(@Optional() private readonly eventsGateway?: EventsGateway) {
    mkdirSync(this.dir, { recursive: true });
    if (!existsSync(this.path)) this.update(presets[0]);
  }

  @Get()
  get() {
    return { active: JSON.parse(readFileSync(this.path, 'utf8')), presets };
  }

  @Put()
  update(@Body() body: typeof presets[number]) {
    const text = (value: unknown) => {
      if (typeof value !== 'string' || !value.trim() || value.length > 60)
        throw new BadRequestException('Tên cây và giai đoạn cần từ 1 đến 60 ký tự.');
      return value.trim();
    };
    const range = (values: number[], min = 0, max = 100) => {
      if (!Array.isArray(values) || values.length !== 2 ||
          !values.every(v => Number.isFinite(v) && v >= min && v <= max) || values[0] >= values[1])
        throw new BadRequestException('Khoảng đo không hợp lệ. Mức thấp phải nhỏ hơn mức cao.');
      return values;
    };
    const next = { name: text(body?.name), stage: text(body?.stage), soil: range(body?.soil),
      temperature: range(body?.temperature, -50, 70), humidity: range(body?.humidity), updatedAt: Date.now() };
    writeFileSync(this.path + '.tmp', JSON.stringify(next));
    renameSync(this.path + '.tmp', this.path);
    const payload = this.get();
    this.eventsGateway?.broadcast('CROP_PROFILE_UPDATED', payload.active);
    return payload;
  }
}
