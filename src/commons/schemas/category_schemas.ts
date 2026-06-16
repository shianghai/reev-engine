import { Schema } from "mongoose";


// ──────────────────────────────────────────────────────────────────────────────
// ENTERTAINMENT & MEDIA
// ──────────────────────────────────────────────────────────────────────────────

export const MovieSchema = new Schema({
    image_url: String,
    thumbnail_url: String,
    video_url: String,
    is_adult: Boolean,
    description: String,
    release_date: String,
    genre_ids: Array,
    id: { type: Schema.Types.Mixed },
    media_type: String,
    title: String,
    rating_count: Number,
    has_video: Boolean,
    language: String,
    rating: Number,
    runtime: Number,
    budget: Number,
    revenue: Number,
    tagline: String,
    status: String,
    production_companies: [String],
    production_countries: [String],
    directors: [String],
    cast: [String],
});

export const TVShowSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    video_url: String,
    first_air_date: String,
    last_air_date: String,
    genre_ids: Array,
    id: { type: Schema.Types.Mixed },
    media_type: String,
    rating: Number,
    rating_count: Number,
    language: String,
    season_count: Number,
    episode_count: Number,
    status: String,
    networks: [String],
    creators: [String],
    cast: [String],
    is_adult: Boolean,
});

export const MusicSchema = new Schema({
    title: String,
    artist: String,
    artists: [String],
    album: String,
    album_art_url: String,
    thumbnail_url: String,
    preview_url: String,
    duration_ms: Number,
    release_date: String,
    genre: String,
    genres: [String],
    track_number: Number,
    disc_number: Number,
    explicit: Boolean,
    popularity: Number,
    isrc: String,
    label: String,
    language: String,
    bpm: Number,
    key: String,
    lyrics_snippet: String,
});

export const PodcastSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    publisher: String,
    language: String,
    episode_count: Number,
    categories: [String],
    website_url: String,
    rss_feed_url: String,
    rating: Number,
    rating_count: Number,
    explicit: Boolean,
    latest_episode_date: String,
    episode_title: String,
    episode_description: String,
    episode_duration_ms: Number,
    episode_url: String,
});

export const VideoGameSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    video_url: String,
    release_date: String,
    platforms: [String],
    genres: [String],
    developers: [String],
    publishers: [String],
    rating: Number,
    rating_count: Number,
    metacritic_score: Number,
    esrb_rating: String,
    is_multiplayer: Boolean,
    is_online: Boolean,
    price: Number,
    currency: String,
    website_url: String,
});

export const BookSchema = new Schema({
    title: String,
    subtitle: String,
    description: String,
    authors: [String],
    publisher: String,
    published_date: String,
    isbn_10: String,
    isbn_13: String,
    page_count: Number,
    categories: [String],
    language: String,
    image_url: String,
    thumbnail_url: String,
    average_rating: Number,
    rating_count: Number,
    price: Number,
    currency: String,
    format: String,
    edition: String,
});

export const AnimeSchema = new Schema({
    title: String,
    title_japanese: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    video_url: String,
    type: String,
    episodes: Number,
    status: String,
    aired_from: String,
    aired_to: String,
    rating: Number,
    rating_count: Number,
    genres: [String],
    studios: [String],
    source: String,
    duration: String,
    age_rating: String,
    season: String,
    year: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// PEOPLE & PERSONALITIES
// ──────────────────────────────────────────────────────────────────────────────

export const PersonSchema = new Schema({
    name: String,
    full_name: String,
    description: String,
    biography: String,
    image_url: String,
    thumbnail_url: String,
    birth_date: String,
    death_date: String,
    birth_place: String,
    nationality: String,
    gender: String,
    occupation: [String],
    known_for: [String],
    website_url: String,
    social_media: {
        twitter: String,
        instagram: String,
        facebook: String,
        linkedin: String,
    },
});

// ──────────────────────────────────────────────────────────────────────────────
// PLACES & GEOGRAPHY
// ──────────────────────────────────────────────────────────────────────────────

export const PlaceSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    address: String,
    city: String,
    state: String,
    country: String,
    postal_code: String,
    latitude: Number,
    longitude: Number,
    place_type: String,
    phone: String,
    website_url: String,
    rating: Number,
    rating_count: Number,
    price_level: Number,
    opening_hours: [String],
    categories: [String],
    amenities: [String],
});

export const CountrySchema = new Schema({
    name: String,
    official_name: String,
    description: String,
    image_url: String,
    flag_url: String,
    capital: String,
    region: String,
    subregion: String,
    population: Number,
    area_km2: Number,
    languages: [String],
    currencies: [String],
    timezones: [String],
    calling_code: String,
    iso_code_2: String,
    iso_code_3: String,
    continent: String,
    gdp: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// ORGANIZATIONS & BUSINESSES
// ──────────────────────────────────────────────────────────────────────────────

export const OrganizationSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    logo_url: String,
    thumbnail_url: String,
    founded_date: String,
    founder: String,
    founders: [String],
    headquarters: String,
    industry: String,
    sector: String,
    type: String,
    employee_count: Number,
    revenue: Number,
    website_url: String,
    phone: String,
    email: String,
    social_media: {
        twitter: String,
        linkedin: String,
        facebook: String,
    },
    stock_ticker: String,
    parent_company: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// PRODUCTS & COMMERCE
// ──────────────────────────────────────────────────────────────────────────────

export const ProductSchema = new Schema({
    name: String,
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    images: [String],
    brand: String,
    manufacturer: String,
    category: String,
    categories: [String],
    price: Number,
    sale_price: Number,
    currency: String,
    availability: String,
    condition: String,
    sku: String,
    upc: String,
    rating: Number,
    rating_count: Number,
    review_count: Number,
    url: String,
    seller: String,
    shipping_cost: Number,
    weight: String,
    dimensions: String,
    color: String,
    size: String,
    material: String,
    features: [String],
});

// ──────────────────────────────────────────────────────────────────────────────
// FOOD & RECIPES
// ──────────────────────────────────────────────────────────────────────────────

export const RecipeSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    author: String,
    prep_time_minutes: Number,
    cook_time_minutes: Number,
    total_time_minutes: Number,
    servings: Number,
    calories: Number,
    cuisine: String,
    course: String,
    diet_type: [String],
    ingredients: [String],
    instructions: [String],
    rating: Number,
    rating_count: Number,
    difficulty: String,
    url: String,
    video_url: String,
    nutrition: {
        protein_g: Number,
        carbs_g: Number,
        fat_g: Number,
        fiber_g: Number,
        sugar_g: Number,
        sodium_mg: Number,
    },
});

export const RestaurantSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    cuisine_type: [String],
    address: String,
    city: String,
    state: String,
    country: String,
    latitude: Number,
    longitude: Number,
    phone: String,
    website_url: String,
    menu_url: String,
    price_range: String,
    rating: Number,
    rating_count: Number,
    opening_hours: [String],
    delivery_available: Boolean,
    takeout_available: Boolean,
    reservation_url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// NEWS & ARTICLES
// ──────────────────────────────────────────────────────────────────────────────

export const NewsArticleSchema = new Schema({
    title: String,
    description: String,
    content: String,
    author: String,
    authors: [String],
    source_name: String,
    source_url: String,
    url: String,
    image_url: String,
    thumbnail_url: String,
    published_date: String,
    updated_date: String,
    category: String,
    tags: [String],
    language: String,
    sentiment: String,
    word_count: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// EDUCATION & ACADEMIC
// ──────────────────────────────────────────────────────────────────────────────

export const CourseSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    instructor: String,
    instructors: [String],
    institution: String,
    platform: String,
    url: String,
    price: Number,
    currency: String,
    is_free: Boolean,
    duration_hours: Number,
    level: String,
    language: String,
    subjects: [String],
    rating: Number,
    rating_count: Number,
    enrollment_count: Number,
    certificate_available: Boolean,
    syllabus: [String],
});

export const AcademicPaperSchema = new Schema({
    title: String,
    abstract: String,
    authors: [String],
    journal: String,
    conference: String,
    published_date: String,
    doi: String,
    url: String,
    pdf_url: String,
    citation_count: Number,
    keywords: [String],
    subjects: [String],
    institution: String,
    volume: String,
    issue: String,
    pages: String,
    language: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// HEALTH & MEDICAL
// ──────────────────────────────────────────────────────────────────────────────

export const MedicalConditionSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    symptoms: [String],
    causes: [String],
    risk_factors: [String],
    treatments: [String],
    prevention: [String],
    affected_body_parts: [String],
    icd_code: String,
    severity: String,
    is_chronic: Boolean,
    is_contagious: Boolean,
    specialist: String,
    url: String,
});

export const DrugSchema = new Schema({
    name: String,
    generic_name: String,
    brand_names: [String],
    description: String,
    image_url: String,
    drug_class: String,
    uses: [String],
    side_effects: [String],
    dosage_forms: [String],
    interactions: [String],
    contraindications: [String],
    manufacturer: String,
    prescription_required: Boolean,
    schedule: String,
    url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// SPORTS & FITNESS
// ──────────────────────────────────────────────────────────────────────────────

export const SportEventSchema = new Schema({
    name: String,
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    sport: String,
    league: String,
    season: String,
    event_date: String,
    venue: String,
    city: String,
    country: String,
    teams: [String],
    participants: [String],
    score: String,
    status: String,
    broadcast_url: String,
    ticket_url: String,
});

export const AthleteSchema = new Schema({
    name: String,
    full_name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    sport: String,
    team: String,
    position: String,
    nationality: String,
    birth_date: String,
    height_cm: Number,
    weight_kg: Number,
    career_start: String,
    achievements: [String],
    stats: { type: Schema.Types.Mixed },
    social_media: {
        twitter: String,
        instagram: String,
    },
});

// ──────────────────────────────────────────────────────────────────────────────
// EVENTS & HAPPENINGS
// ──────────────────────────────────────────────────────────────────────────────

export const EventSchema = new Schema({
    name: String,
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    event_type: String,
    start_date: String,
    end_date: String,
    start_time: String,
    end_time: String,
    timezone: String,
    venue: String,
    address: String,
    city: String,
    country: String,
    latitude: Number,
    longitude: Number,
    organizer: String,
    url: String,
    ticket_url: String,
    price: Number,
    currency: String,
    is_free: Boolean,
    is_virtual: Boolean,
    categories: [String],
    performers: [String],
    attendance_count: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// SCIENCE & NATURE
// ──────────────────────────────────────────────────────────────────────────────

export const AnimalSchema = new Schema({
    name: String,
    common_name: String,
    scientific_name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    kingdom: String,
    phylum: String,
    class_name: String,
    order: String,
    family: String,
    genus: String,
    species: String,
    habitat: [String],
    diet: String,
    lifespan: String,
    conservation_status: String,
    weight: String,
    height: String,
    region: [String],
    is_endangered: Boolean,
});

export const PlantSchema = new Schema({
    name: String,
    common_name: String,
    scientific_name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    family: String,
    genus: String,
    species: String,
    plant_type: String,
    native_region: [String],
    climate_zone: [String],
    sunlight: String,
    water_needs: String,
    soil_type: String,
    bloom_season: String,
    height: String,
    is_edible: Boolean,
    is_toxic: Boolean,
    uses: [String],
});

export const ChemicalElementSchema = new Schema({
    name: String,
    symbol: String,
    atomic_number: Number,
    atomic_mass: Number,
    description: String,
    image_url: String,
    category: String,
    group: Number,
    period: Number,
    block: String,
    electron_configuration: String,
    melting_point_c: Number,
    boiling_point_c: Number,
    density: Number,
    discovery_year: Number,
    discovered_by: String,
    uses: [String],
});

// ──────────────────────────────────────────────────────────────────────────────
// TECHNOLOGY & SOFTWARE
// ──────────────────────────────────────────────────────────────────────────────

export const SoftwareSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    logo_url: String,
    thumbnail_url: String,
    version: String,
    developer: String,
    publisher: String,
    platform: [String],
    os_support: [String],
    license_type: String,
    is_open_source: Boolean,
    programming_languages: [String],
    categories: [String],
    price: Number,
    currency: String,
    is_free: Boolean,
    download_url: String,
    website_url: String,
    repository_url: String,
    release_date: String,
    rating: Number,
    rating_count: Number,
    download_count: Number,
});

export const HardwareSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    brand: String,
    manufacturer: String,
    model: String,
    category: String,
    release_date: String,
    price: Number,
    currency: String,
    specifications: { type: Schema.Types.Mixed },
    weight: String,
    dimensions: String,
    color: [String],
    connectivity: [String],
    battery_life: String,
    warranty: String,
    rating: Number,
    rating_count: Number,
    url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// VEHICLES & TRANSPORTATION
// ──────────────────────────────────────────────────────────────────────────────

export const VehicleSchema = new Schema({
    name: String,
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    make: String,
    model: String,
    year: Number,
    body_type: String,
    vehicle_type: String,
    engine_type: String,
    fuel_type: String,
    transmission: String,
    drivetrain: String,
    horsepower: Number,
    torque: String,
    fuel_economy_mpg: Number,
    seating_capacity: Number,
    price: Number,
    msrp: Number,
    currency: String,
    mileage: Number,
    color: String,
    vin: String,
    features: [String],
    safety_rating: Number,
    url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// REAL ESTATE & PROPERTY
// ──────────────────────────────────────────────────────────────────────────────

export const RealEstateSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    images: [String],
    property_type: String,
    listing_type: String,
    price: Number,
    currency: String,
    address: String,
    city: String,
    state: String,
    country: String,
    postal_code: String,
    latitude: Number,
    longitude: Number,
    bedrooms: Number,
    bathrooms: Number,
    area_sqft: Number,
    lot_size_sqft: Number,
    year_built: Number,
    parking_spaces: Number,
    amenities: [String],
    agent_name: String,
    agent_phone: String,
    url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// JOBS & CAREERS
// ──────────────────────────────────────────────────────────────────────────────

export const JobListingSchema = new Schema({
    title: String,
    description: String,
    company: String,
    company_logo_url: String,
    image_url: String,
    location: String,
    city: String,
    state: String,
    country: String,
    is_remote: Boolean,
    job_type: String,
    experience_level: String,
    salary_min: Number,
    salary_max: Number,
    salary_currency: String,
    salary_period: String,
    skills: [String],
    qualifications: [String],
    benefits: [String],
    industry: String,
    posted_date: String,
    closing_date: String,
    apply_url: String,
    url: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// FINANCE & ECONOMICS
// ──────────────────────────────────────────────────────────────────────────────

export const StockSchema = new Schema({
    name: String,
    symbol: String,
    description: String,
    image_url: String,
    logo_url: String,
    exchange: String,
    currency: String,
    price: Number,
    open: Number,
    high: Number,
    low: Number,
    close: Number,
    volume: Number,
    market_cap: Number,
    pe_ratio: Number,
    dividend_yield: Number,
    week_52_high: Number,
    week_52_low: Number,
    sector: String,
    industry: String,
    country: String,
    url: String,
});

export const CryptocurrencySchema = new Schema({
    name: String,
    symbol: String,
    description: String,
    image_url: String,
    logo_url: String,
    price_usd: Number,
    market_cap_usd: Number,
    volume_24h_usd: Number,
    circulating_supply: Number,
    total_supply: Number,
    max_supply: Number,
    change_24h_percent: Number,
    change_7d_percent: Number,
    rank: Number,
    blockchain: String,
    consensus_mechanism: String,
    launch_date: String,
    website_url: String,
    whitepaper_url: String,
    all_time_high: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// TRAVEL & TOURISM
// ──────────────────────────────────────────────────────────────────────────────

export const HotelSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    images: [String],
    address: String,
    city: String,
    state: String,
    country: String,
    latitude: Number,
    longitude: Number,
    star_rating: Number,
    rating: Number,
    rating_count: Number,
    price_per_night: Number,
    currency: String,
    amenities: [String],
    room_types: [String],
    check_in_time: String,
    check_out_time: String,
    phone: String,
    website_url: String,
    booking_url: String,
});

export const FlightSchema = new Schema({
    airline: String,
    flight_number: String,
    description: String,
    image_url: String,
    logo_url: String,
    departure_airport: String,
    departure_city: String,
    arrival_airport: String,
    arrival_city: String,
    departure_date: String,
    departure_time: String,
    arrival_date: String,
    arrival_time: String,
    duration_minutes: Number,
    stops: Number,
    cabin_class: String,
    price: Number,
    currency: String,
    aircraft_type: String,
    booking_url: String,
});

export const TouristAttractionSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    images: [String],
    address: String,
    city: String,
    country: String,
    latitude: Number,
    longitude: Number,
    category: String,
    categories: [String],
    rating: Number,
    rating_count: Number,
    opening_hours: [String],
    admission_price: Number,
    currency: String,
    is_free: Boolean,
    website_url: String,
    phone: String,
    recommended_duration: String,
});

// ──────────────────────────────────────────────────────────────────────────────
// FASHION & APPAREL
// ──────────────────────────────────────────────────────────────────────────────

export const FashionItemSchema = new Schema({
    name: String,
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    images: [String],
    brand: String,
    designer: String,
    category: String,
    subcategory: String,
    gender: String,
    size: [String],
    color: [String],
    material: [String],
    pattern: String,
    style: String,
    season: String,
    price: Number,
    sale_price: Number,
    currency: String,
    availability: String,
    url: String,
    rating: Number,
    rating_count: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// ART & CREATIVE WORKS
// ──────────────────────────────────────────────────────────────────────────────

export const ArtworkSchema = new Schema({
    title: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    artist: String,
    artists: [String],
    creation_date: String,
    period: String,
    medium: String,
    style: String,
    movement: String,
    dimensions: String,
    location: String,
    museum: String,
    collection_name: String,
    url: String,
    is_public_domain: Boolean,
});

// ──────────────────────────────────────────────────────────────────────────────
// LEGAL & GOVERNMENT
// ──────────────────────────────────────────────────────────────────────────────

export const LegalDocumentSchema = new Schema({
    title: String,
    description: String,
    document_type: String,
    jurisdiction: String,
    court: String,
    case_number: String,
    date_filed: String,
    date_decided: String,
    parties: [String],
    judges: [String],
    status: String,
    summary: String,
    url: String,
    pdf_url: String,
    citation: String,
    practice_area: String,
    keywords: [String],
});

export const GovernmentEntitySchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    logo_url: String,
    entity_type: String,
    parent_entity: String,
    jurisdiction: String,
    country: String,
    head_of_entity: String,
    established_date: String,
    website_url: String,
    phone: String,
    address: String,
    services: [String],
    budget: Number,
    employee_count: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// WEATHER & ENVIRONMENT
// ──────────────────────────────────────────────────────────────────────────────

export const WeatherSchema = new Schema({
    location: String,
    city: String,
    country: String,
    latitude: Number,
    longitude: Number,
    description: String,
    image_url: String,
    icon_url: String,
    temperature_c: Number,
    feels_like_c: Number,
    humidity_percent: Number,
    wind_speed_kmh: Number,
    wind_direction: String,
    pressure_hpa: Number,
    visibility_km: Number,
    uv_index: Number,
    condition: String,
    forecast_date: String,
    sunrise: String,
    sunset: String,
    precipitation_mm: Number,
});

// ──────────────────────────────────────────────────────────────────────────────
// SOCIAL MEDIA & PROFILES
// ──────────────────────────────────────────────────────────────────────────────

export const SocialMediaProfileSchema = new Schema({
    username: String,
    display_name: String,
    description: String,
    bio: String,
    image_url: String,
    thumbnail_url: String,
    banner_url: String,
    platform: String,
    profile_url: String,
    followers_count: Number,
    following_count: Number,
    post_count: Number,
    is_verified: Boolean,
    joined_date: String,
    location: String,
    website_url: String,
});

export const SocialMediaPostSchema = new Schema({
    author: String,
    author_image_url: String,
    content: String,
    image_url: String,
    thumbnail_url: String,
    video_url: String,
    platform: String,
    post_url: String,
    post_type: String,
    published_date: String,
    likes_count: Number,
    comments_count: Number,
    shares_count: Number,
    views_count: Number,
    hashtags: [String],
    mentions: [String],
    language: String,
    is_verified_author: Boolean,
});

// ──────────────────────────────────────────────────────────────────────────────
// WEB / SEARCH (existing Google schema)
// ──────────────────────────────────────────────────────────────────────────────

export const GoogleSchema = new Schema({
    title: String,
    description: String,
    url: String,
    display_url: String,
    thumbnail_url: String,
    image_url: String,
    video_url: String,
    has_video: Boolean,
    // AI-enriched fields (populated by page crawler + AI analysis)
    ai_summary: String,
    ai_category: {
        type: String,
        enum: [
            'article', 'product', 'video', 'social_media', 'news', 'blog',
            'documentation', 'forum', 'wiki', 'academic', 'recipe', 'event',
            'directory', 'other',
        ],
    },
    ai_keywords: [String],
    ai_sentiment: {
        type: String,
        enum: ['positive', 'negative', 'neutral', 'mixed'],
    },
    ai_relevance_score: Number,
    ai_content_quality: {
        type: String,
        enum: ['high', 'medium', 'low'],
    },
    ai_language: String,
    ai_entities: [String],
    ai_topics: [String],
});
